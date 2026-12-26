import { hasCode, trustQuestionWait, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, commandText, homeTrustWords, roles } from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { chooseConversation, type ConversationChoice } from './conversation.js';
import { readOwnCoordinatorSession, readOwnLastSeen } from './last-seen.js';
import { requireWorkerFolder, resumeLine, resumeWorker, type ProxyAnswers } from './launch.js';
import { listPanes } from './panes.js';
import { listWorkerRecords, type InvalidWorker, type WorkerRecord } from './registry.js';

/**
 * The recovery after the tmux server was killed (design 4.11, "After a machine restart"): `start` makes the session again, and
 * then the coordinator and each recorded worker run again with the session id that they had. A session id enters a command line
 * only when the pointer and the last-seen line pass the owner check. The check keeps a pointer from naming the session of the
 * coordinator or of another worker. It does not prove who wrote the line: the pointer and the line stay hints.
 * A coordinator or a worker with no usable id never gets a guess: the coordinator starts a new conversation, and a worker is
 * skipped with a warning that names the command to start it by hand.
 */

const coordinatorWarning = (home: string, reason: string): string =>
  `The earlier conversation of the ${roles.coordinator} is NOT resumed: ${reason} (${layoutOf(home).coordinatorLastSessionFile}). ` +
  'A new conversation starts.';

/**
 * The session that the coordinator resumes. The pointer in the run-time folder is a hint, so the id counts only when the line
 * that it names records the id of the node (`readOwnCoordinatorSession`). No pointer gives a new conversation with no warning.
 * A pointer that is not valid, a line that is not the line of the node, and a pointer that can not be read each give a new
 * conversation and one warning. So does a session that never got a prompt (`chooseConversation`). This call never fails: a
 * coordinator that can not resume still starts.
 */
export const coordinatorResumeOf = async (deps: Deps, home: string, nodeId: string): Promise<ConversationChoice> => {
  const read = await readOwnCoordinatorSession(deps, home, nodeId);
  if (!read.ok) {
    return { resumeId: null, warning: coordinatorWarning(home, `the pointer can not be read: ${read.error.message}`) };
  }
  switch (read.value.state) {
    case 'valid':
      return chooseConversation(deps, { home, workerId: null, line: read.value.line });
    case 'absent':
      return { resumeId: null, warning: null };
    case 'invalid':
    case 'not-owned':
      return { resumeId: null, warning: coordinatorWarning(home, read.value.reason) };
    default: {
      const unreachable: never = read.value;
      return unreachable;
    }
  }
};

export interface RecoveryRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  readonly config: FactoryConfig;
  /** The proxy answers of the run. The caller makes them once, so each proxy is asked once for the whole run. */
  readonly proxyAnswers: ProxyAnswers;
}

/** The ids of the workers by what happened. A folder with no valid record is named by its folder name. */
export interface RecoveryReport {
  /** The workers whose pane runs and whose session wrote its line. */
  readonly resumed: readonly string[];
  /** The workers whose pane runs with a new conversation, because their session never got a prompt. */
  readonly started: readonly string[];
  /** The workers with no usable id, and the folders with no valid record. Nothing started for them. */
  readonly skipped: readonly string[];
  /** The workers whose launch failed or was not confirmed. A pane that the launch made stays. */
  readonly failed: readonly string[];
}

type Outcome = keyof RecoveryReport;

/** What a recovery did: the report that the output prints, and the workers of `failed` whose new pane waits on a folder trust question. */
export interface RecoveryRun {
  readonly report: RecoveryReport;
  /** The workers of `report.failed` whose launch was not confirmed because the pane waits on a folder trust question. */
  readonly waitsOnTrust: readonly string[];
}

/** What happened to one worker: an outcome of the report, or `waits` for a worker that did not start again because its pane waits on a folder trust question. */
type WorkerOutcome = Outcome | 'waits';

const skipWarning = (home: string, id: string, reason: string): string =>
  `The ${roles.worker} ${id} is NOT resumed: ${reason}. ` +
  `Its pointer file is ${workerPathsOf(home, id).lastSessionFile}. Run "${commandText(resumeLine(id))}" to start it again.`;

const failedWarning = (id: string, error: CliError): string =>
  `The ${roles.worker} ${id} did not start again: ${error.message}. ` +
  (error.hint ?? `Run "${commandText(resumeLine(id))}" to try again.`);

const invalidWarning = (folder: InvalidWorker): string =>
  `The folder ${folder.name} in the folder of the ${roles.worker}s has no valid record: ${folder.reason}. It is NOT resumed.`;

/** One worker: read its id strictly, then resume it. Every problem is a warning, so the run goes on. */
const recoverWorker = async (deps: Deps, request: RecoveryRequest, record: WorkerRecord): Promise<WorkerOutcome> => {
  const { home, config, proxyAnswers } = request;
  const { id } = record;
  if (record.folder !== undefined) {
    const checked = await requireWorkerFolder(deps, home, record);
    if (!checked.ok) {
      deps.warn(failedWarning(id, checked.error));
      return 'failed';
    }
  }
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) {
    deps.warn(skipWarning(home, id, `the last-seen line can not be read: ${seen.error.message}`));
    return 'skipped';
  }
  if (seen.value.state === 'unknown') {
    deps.warn(skipWarning(home, id, seen.value.reason));
    return 'skipped';
  }
  const { resumeId, warning } = await chooseConversation(deps, {
    home, workerId: id, line: seen.value.line, folderWorker: record.folder !== undefined,
  });
  if (warning !== null) deps.warn(warning);
  const launched = await resumeWorker(deps, {
    home,
    config,
    worker: record,
    retry: resumeLine(id),
    ...(resumeId === null ? {} : { resumeId }),
    proxyAnswers,
  });
  if (!launched.ok) {
    deps.warn(failedWarning(id, launched.error));
    return hasCode(launched.error, trustQuestionWait) ? 'waits' : 'failed';
  }
  for (const note of launched.value.warnings) deps.warn(note);
  if (resumeId !== null) return 'resumed';
  // A launch with no session to resume does not wait for the session, so a folder question can come after it.
  deps.warn(homeTrustWords.workerNew(launched.value.paneId, id));
  return 'started';
};

/**
 * Resume each recorded worker with the id of its newest session, one worker at a time. The caller has checked the root, tools
 * and session. For each worker, in order of the ids:
 * - the id comes from the pointer and the line of the worker (`readOwnLastSeen`): a pointer that is absent or not valid, a line
 *   of another session, a line with no session marker (an old hook) and a pointer that another worker shares are not owned.
 *   The worker is skipped with one warning that names the worker, its pointer file and the command that starts it;
 * - an owned session that never got a prompt gives a new conversation and one warning (`chooseConversation`);
 * - the launch writes the hook settings of the work copy before the pane (`resumeWorker`), asks the proxy of the worker at most
 *   once for the run (`proxyAnswers`) and waits for the session to write its line. A launch that fails, or that is not confirmed,
 *   is one warning that names the worker. It is not tried again, and the run goes on. A pane that the launch made stays. A worker
 *   whose pane waits on a folder trust question is one of the failed workers, and `waitsOnTrust` names it too.
 * A folder with no valid record is skipped with a warning. The warnings are printed at once. The failure is a list of the workers
 * that can not be read (a workers folder that is a link is a security stop), and nothing has started then.
 */
export const recoverWorkers = async (deps: Deps, request: RecoveryRequest): Promise<CliResult<RecoveryRun>> => {
  const listed = await listWorkerRecords(deps, request.home);
  if (!listed.ok) return listed;
  const report: Record<Outcome, string[]> = { resumed: [], started: [], skipped: [], failed: [] };
  const waitsOnTrust: string[] = [];
  for (const record of listed.value.workers) {
    const outcome = await recoverWorker(deps, request, record);
    report[outcome === 'waits' ? 'failed' : outcome].push(record.id);
    if (outcome === 'waits') waitsOnTrust.push(record.id);
  }
  for (const folder of listed.value.invalid) {
    deps.warn(invalidWarning(folder));
    report.skipped.push(folder.name);
  }
  return ok({ report, waitsOnTrust });
};

/**
 * The recorded workers that have no live pane in a session that runs already, in order of the ids. A pane whose program ended is
 * no live pane. The caller has checked that the session belongs to its home. A folder with no valid record is not named: no command
 * starts it. With no recorded worker, no pane list is read. Nothing is changed, and no worker is started.
 */
export const workersWithoutPane = async (deps: Deps, home: string, session: string): Promise<CliResult<readonly string[]>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  if (listed.value.workers.length === 0) return ok([]);
  const panes = await listPanes(deps, session);
  if (!panes.ok) return panes;
  const live = new Set(panes.value.flatMap((row) => (row.dead || row.worker === null ? [] : [row.worker])));
  return ok(listed.value.workers.flatMap((record) => (live.has(record.id) ? [] : [record.id])));
};

/**
 * The one warning of a start that finds its session running: it names each worker with no live pane and the command that starts
 * it. A worker that was stopped on purpose stays stopped.
 */
export const noPaneWarning = (ids: readonly string[]): string =>
  `The session runs already. These ${roles.worker}s have no live pane: ` +
  `${ids.map((id) => `${id} (start it with "${commandText(resumeLine(id))}")`).join(', ')}. ` +
  `"${commandText(commands.start)}" does not start them, because a ${roles.worker} that was stopped on purpose must stay stopped. ` +
  `To start every ${roles.worker} again, run "${commandText(commands.reboot)}". It stops the running ${roles.worker}s first.`;
