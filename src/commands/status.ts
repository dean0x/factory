import type { CliResult } from '../cli/errors.js';
import { displayLine, tableLines, type CommandOutput, type OutLine } from '../cli/output.js';
import { fileTransport } from '../comms/transport.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, openSessionText, refreshWords, roles, schemaIds, statusWords } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { readNodeFacts, reportDocOf, type NodeFacts } from '../report/build.js';
import { writeReportFile } from '../report/outbox.js';
import { cleanRefreshText, readRefreshRun, refreshActingRemedy, refreshResultCommand } from '../workers/refresh-record.js';
import { readOwnCoordinatorSession } from '../workers/last-seen.js';
import { readCoordinatorPane } from '../workers/panes.js';
import { openSessionsOf, openSessionWarnings, type RunState, type SessionNow } from '../workers/recovery-open.js';
import { readRecoveryRun, recoveryRunIsLive, type RecoveryRecord } from '../workers/recovery-record.js';
import { boardRowOf, shownStateOf, workerPlaceOf, type WorkerStatus } from '../workers/status.js';
import { readStopMark } from '../workers/stop-mark.js';
import { evidenceOf, type WorkItem, type WorkItemPort } from '../workers/work-items.js';
import { openBoard } from './board-open.js';
import { coordinatorEndedRemedy } from './start.js';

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

/**
 * Write the report file from the facts that this run read. The writer makes no file and no folder for a node with no factory folder,
 * and that is no fault. A board that cannot be read (the report would hold a wrong picture) and a write that fails give one warning
 * line. A warning never changes the exit code or the text of `status`.
 */
const refreshReport = async (deps: Deps, home: string, facts: NodeFacts): Promise<readonly string[]> => {
  const document = reportDocOf(facts);
  const written = document.ok ? await writeReportFile(deps, home, document.value) : document;
  return written.ok ? [] : [`the report file was not written: ${displayLine(written.error.message)}`];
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

/** The live pane and the own line of the coordinator now. The failure is a pane that can not be read. */
const coordinatorNow = async (deps: Deps, home: string, node: string, sessionRuns: boolean): Promise<CliResult<SessionNow>> => {
  const pane = sessionRuns ? await readCoordinatorPane(deps, node) : ok(null);
  if (!pane.ok) return pane;
  const seen = await readOwnCoordinatorSession(deps, home);
  return ok({
    paneId: pane.value === null || pane.value.dead ? null : pane.value.paneId,
    line: seen.ok && seen.value.state === 'valid' ? seen.value.line : null,
  });
};

/** The workers of the table as the recovery record looks at them: the live pane and the own line of each. */
const workersNow = ({ status: { entries, lines } }: NodeFacts): ReadonlyMap<string, SessionNow> =>
  new Map(entries.map(({ id, running, pane }) => {
    const read = lines.get(id);
    return [id, { paneId: running ? pane : null, line: read?.kind === 'line' ? read.line : null }];
  }));

const runStateOf = async (deps: Deps, record: RecoveryRecord): Promise<RunState> => {
  const live = await recoveryRunIsLive(deps, record);
  if (!live.ok) return 'unchecked';
  return live.value ? 'live' : 'ended';
};

/**
 * The sessions of the last recovery that are still open (design 4.11), decided at each read. It writes nothing, and it changes
 * neither the report, the status JSON nor the exit code. A damaged record gives one warning, and no record gives none.
 */
const recoveryWarnings = async (deps: Deps, home: string, facts: NodeFacts): Promise<readonly string[]> => {
  const { id: node, status: { running } } = facts;
  const read = await readRecoveryRun(deps, home);
  if (read.state === 'absent') return [];
  if (read.state === 'damaged') return [displayLine(openSessionText.damaged(read.reason))];
  const { record } = read;
  const run = await runStateOf(deps, record);
  const inRecord = record.rows.some(({ role }) => role === roles.coordinator);
  const coordinator = inRecord ? await coordinatorNow(deps, home, node, running) : null;
  const unchecked = coordinator === null || coordinator.ok
    ? []
    : [displayLine(openSessionText.coordinatorUnchecked(record.command, coordinator.error.message))];
  const now = { coordinator: coordinator?.ok === true ? coordinator.value : null, workers: workersNow(facts) };
  const open = [];
  for (const session of openSessionsOf(record, now, run)) {
    // A stop mark closes the row of a worker, and so does a damaged mark.
    if (session.role === roles.worker && (await readStopMark(deps, home, session.id)).kind !== 'none') continue;
    open.push(session);
  }
  const context = { command: record.command, run, sessionRuns: running, coordinatorRemedy: coordinatorEndedRemedy(node, home) };
  return [...unchecked, ...openSessionWarnings(open, context)];
};

/**
 * `status`: each worker with its state, its work item and its idle state. It reads the facts of the node with the one builder of the
 * report (`readNodeFacts`), which reads what `worker list` reads (the registry, one list of the panes and the last-seen line of each
 * worker) and asks the work item port for the work items. Its one change is the report file, which it writes from the same facts
 * (`refreshReport`). With no tmux session of this factory, every worker is stopped. A worker is idle only when its pane
 * lives, its session waits at the prompt and its last event is older than `limits.idle_after`. The work item is shown but it does
 * not set the idle state. The port is a required parameter, so no caller can leave the work items out. Each worker of the JSON carries the
 * `boardRowOf` facts, the same as in `worker list`, and its `workItem` holds the evidence alone (`evidenceOf`). Each cell of the table is one
 * clean line. The warnings also name the sessions of the last recovery that are still open (`recoveryWarnings`).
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
  const refresh = await refreshWarning(deps, home);
  const recovery = await recoveryWarnings(deps, home, read.value);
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
    warnings: [...warnings, ...refreshed, ...(refresh === null ? [] : [refresh]), ...recovery],
    failed: false,
  });
};
