import {
  failure, hasCode, paneNotFound, stopCaseRefused, stopMarkHolds, trustQuestionWait, type CliError, type CliResult,
} from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import { coordinatorLaunchWords } from '../commands/start.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { respawnPaneArgs, type LiveCoordinatorPane, type PaneRow } from '../launch/tmux.js';
import { tmuxStep } from '../launch/tmux-run.js';
import { commands, commandText, env, lastSeen, launchConfirm, refreshText, refreshWait, roles, stopCaseOfState } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { wordsOfStartCommand } from './binding.js';
import { coordinatorQuestion, showsTrustQuestion } from './confirm.js';
import { chooseConversation } from './conversation.js';
import {
  promptStateOf, readOwnCoordinatorSession, readOwnLastSeen, type LastSeen,
} from './last-seen.js';
import { chooseProxy, newProxyAnswers, resumeLine, resumeWorker, sessionProxyWish, workerProxyWish } from './launch.js';
import { checkTargets } from './lifecycle.js';
import { readCoordinatorPane, readPanes, requireBoundPane, requireCoordinatorPane } from './panes.js';
import {
  claimRefreshRun, readOwnRefreshRun, readRefreshRun, refreshCoordinatorRemedy, refreshNoticeLimit, refreshResultCommand, skippedRefresh, updateRefreshRun,
  type RefreshFault, type RefreshOutcome, type RefreshRole, type RefreshRunChange, type RefreshRunRecord,
} from './refresh-record.js';
import { requireRecord, type WorkerRecord } from './registry.js';
import { readLiveCoordinator, readLiveSession } from './session-checks.js';
import { readWorkerPanes } from './slot.js';
import { stopWorker, terminatePane } from './stop.js';

export interface RefreshTarget {
  readonly home: string;
  readonly config: FactoryConfig;
}

export interface RefreshRequest extends RefreshTarget {
  readonly token: string;
}

interface WorkerCheck {
  readonly id: string;
  readonly ready: boolean;
  readonly skip?: Extract<RefreshOutcome, { status: 'skipped' }>;
}

interface RefreshPoll {
  readonly panes: readonly PaneRow[];
  readonly workers: readonly WorkerCheck[];
}

const keys = lastSeen.keys;
const AGAIN = commands.refresh;
const REFRESH = commandText(AGAIN);
const RETRY = `Run "${REFRESH}" again.`;
const START = `Check the ${roles.coordinator} pane. If its process ended, run "${commandText(commands.start)}".`;
const RESULT = `Run "${refreshResultCommand}" to see the last refresh run.`;
const MAX_SLEEPS = Math.ceil(refreshWait.idleCapMs / refreshWait.intervalMs);
// Leave room for the role and id in the record's bounded fault text.
const DETAIL_LIMIT = 900;

const nodeOf = ({ config }: RefreshTarget): string => config.core.node.id;
const resumeRemedy = (id: string): string => `Check the ${roles.worker} pane. If its process ended, run "${commandText(resumeLine(id))}".`;
/** A text that fits in the refresh record: one line with a bounded length. */
const faultText = (text: string): string => displayLine(text, DETAIL_LIMIT).slice(0, DETAIL_LIMIT);
const saved = (deps: Deps, { home, token }: RefreshRequest, change: RefreshRunChange) =>
  updateRefreshRun(deps, home, token, change);

const sessionFault = (role: RefreshRole, id: string, error: CliError, remedy: string): RefreshOutcome => ({
  role, id, status: hasCode(error, trustQuestionWait) ? 'trust-wait' : 'fault',
  warning: faultText(`${role} ${id}: ${error.message}`),
  remedy: faultText(error.hint ?? remedy),
});

/** The session runs again: with its conversation, or with a new one when `resumeId` is null. */
const running = (role: RefreshRole, id: string, resumeId: string | null): RefreshOutcome =>
  ({ role, id, status: resumeId === null ? 'started' : 'resumed' });

const withNotices = (outcome: RefreshOutcome, notices: readonly string[]): RefreshOutcome =>
  notices.length === 0 ? outcome : { ...outcome, notices: [...new Set(notices)].slice(0, refreshNoticeLimit) };

const restartPath = (startCommand: string, home: string): CliResult<string> => {
  const words = wordsOfStartCommand(startCommand);
  // The launch puts the PATH assignment immediately before the home assignment.
  const assignment = words?.[words.indexOf(`${env.home}=${home}`) - 1];
  const prefix = `${env.path}=`;
  const path = assignment?.startsWith(prefix) === true ? assignment.slice(prefix.length) : '';
  return path === '' || path.includes('\0')
    ? failure(`the pane start command has no ${env.path} value for refresh`,
        `Leave the pane open until you can restart it from a terminal. Run "${refreshResultCommand}" for the result.`)
    : ok(path);
};

const idleFault = (role: RefreshRole, id: string): RefreshOutcome => ({
  role, id, status: 'fault', warning: `${role} ${id} was not idle before the refresh wait ended`,
  remedy: `Wait until it returns to its prompt. ${RETRY}`,
});

const readRunningPanes = async (deps: Deps, target: RefreshTarget): Promise<CliResult<readonly PaneRow[]>> => {
  const session = nodeOf(target);
  const panes = await readPanes(deps, session, target.home, REFRESH);
  if (!panes.ok) return panes;
  return panes.value === null ? failure(`the tmux session ${session} does not run`, START) : ok(panes.value);
};

/** Read one own pane list and check the live state of each pending worker. */
export const pollOnce = async (
  deps: Deps, target: RefreshTarget, pending: readonly string[],
): Promise<CliResult<RefreshPoll>> => {
  const panes = await readRunningPanes(deps, target);
  if (!panes.ok) return panes;
  const workers: WorkerCheck[] = [];
  for (const id of pending) {
    const pane = panes.value.find(({ worker, dead }) => worker === id && !dead);
    if (pane === undefined || pane.pid === null) {
      workers.push({ id, ready: false, skip: skippedRefresh(roles.worker, id, { message: 'it has no live pane' }) });
      continue;
    }
    const seen = await readLiveSession(deps, { home: target.home, workerId: id, pid: pane.pid, again: AGAIN });
    const current = seen.ok ? seen.value : { state: 'unknown' as const, reason: seen.error.message };
    if (current.state === 'unknown') {
      workers.push({ id, ready: false, skip: skippedRefresh(roles.worker, id, { message: current.reason }) });
      continue;
    }
    workers.push({ id, ready: promptStateOf(current.line, 'required') === 'prompt' });
  }
  return ok({ panes: panes.value, workers });
};

/** Run checks and act on one ready worker. Null means the idle gate refused; the worker stays pending. */
export const actWorker = async (
  deps: Deps, request: RefreshRequest, id: string, panes: readonly PaneRow[],
): Promise<CliResult<RefreshOutcome | null>> => {
  const { home, config, token } = request;
  const session = nodeOf(request);
  const own = await readOwnRefreshRun(deps, home, token);
  if (!own.ok) return own;
  const { quiet, notices } = collectNotices(deps);
  const fault = (error: CliError) => {
    const remedy = resumeRemedy(id);
    const cause = hasCode(error, paneNotFound) ? { ...error, hint: remedy } : error;
    return ok(withNotices(sessionFault(roles.worker, id, cause, remedy), [...notices]));
  };
  const record = await requireRecord(quiet, home, id, commandText(resumeLine(id)));
  if (!record.ok) return fault(record.error);
  const workerPanes = panes.filter(({ worker }) => worker === id);
  const checked = await checkTargets(quiet, { home, again: AGAIN, panes: workerPanes, launches: [record.value] });
  if (!checked.ok) return fault(checked.error);
  const proxyAnswers = newProxyAnswers();
  const proxy = await chooseProxy(quiet, config, workerProxyWish(config, id, AGAIN), proxyAnswers);
  if (!proxy.ok) return fault(proxy.error);
  const row = workerPanes.find(({ dead }) => !dead);
  if (row === undefined) return fault(failure(`the ${roles.worker} has no live pane to refresh`).error);
  const pane = await requireBoundPane(quiet, { paneId: row.paneId, workerId: id, again: AGAIN });
  if (!pane.ok) return fault(pane.error);
  const path = restartPath(pane.value.startCommand, home);
  if (!path.ok) return fault(path.error);
  const marked = await saved(quiet, request, { kind: 'acting', role: roles.worker, id });
  if (!marked.ok) return marked;
  const stopped = await stopWorker(quiet, {
    home, session, workerId: id, allowed: [stopCaseOfState.prompt], again: AGAIN, draftsWarned: true,
  });
  if (!stopped.ok && hasCode(stopped.error, stopCaseRefused)) {
    if (stopped.error.kind === 'not-ready') {
      return ok(withNotices(skippedRefresh(roles.worker, id, { message: stopped.error.message }), [...notices]));
    }
    const cleared = await saved(quiet, request, { kind: 'clear-acting' });
    return cleared.ok ? ok(null) : cleared;
  }
  if (!stopped.ok) return fault(stopped.error);
  const launchDeps = { ...quiet, env: { ...quiet.env, [env.path]: path.value } };
  const launched = await resumeStoppedWorker(launchDeps, request, record.value, proxyAnswers);
  if (!launched.ok) return launched;
  const launchNotices = launched.value.notices ?? (proxy.value.warning === undefined ? [] : [proxy.value.warning]);
  return ok(withNotices(launched.value, [...launchNotices, ...notices]));
};

const resumeStoppedWorker = async (
  deps: Deps, request: RefreshRequest, worker: WorkerRecord,
  proxyAnswers: ReturnType<typeof newProxyAnswers>,
): Promise<CliResult<RefreshOutcome>> => {
  const { home, config } = request;
  const session = nodeOf(request);
  const id = worker.id;
  const retry = resumeLine(id);
  const remedy = resumeRemedy(id);
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return ok(sessionFault(roles.worker, id, seen.error, remedy));
  if (seen.value.state !== 'valid') {
    return ok(sessionFault(roles.worker, id, failure(`no session id after the stop: ${seen.value.reason}`).error, remedy));
  }
  const panes = await readRunningPanes(deps, request);
  if (!panes.ok) return panes;
  const bound = await readWorkerPanes(deps, { home, session, workerId: id, again: retry, panes: panes.value });
  if (!bound.ok) return ok(sessionFault(roles.worker, id, bound.error, remedy));
  if (bound.value.live.length !== 0) {
    return ok(sessionFault(roles.worker, id, failure(`the ${roles.worker} already has a live pane`).error, remedy));
  }
  const { resumeId, warning } = await chooseConversation(deps, { home, workerId: id, line: seen.value.line });
  if (warning !== null) deps.warn(warning);
  const launched = await resumeWorker(deps, {
    home, config, retry, worker, proxyAnswers, deadPanes: bound.value.dead,
    ...(resumeId === null ? {} : { resumeId }),
    prompt: refreshText.continue,
    keepStopped: true,
  });
  if (!launched.ok) {
    // A person stopped the worker during the run, so it stays stopped.
    if (hasCode(launched.error, stopMarkHolds)) {
      const { message } = launched.error;
      return ok(skippedRefresh(roles.worker, id, { message, hint: `Run "${commandText(retry)}".` }));
    }
    const error = hasCode(launched.error, trustQuestionWait) ? launched.error : failure(launched.error.message).error;
    return ok(sessionFault(roles.worker, id, error, remedy));
  }
  const outcome = launched.value.noHookCheck === true || launched.value.lineConfirmed === true ? running(roles.worker, id, resumeId)
    : sessionFault(roles.worker, id, failure('the continue line was not confirmed').error, remedy);
  return ok(withNotices(outcome, launched.value.warnings));
};

const eventAfter = (line: LastSeen, time: number): boolean => Date.parse(line[keys.eventAt] ?? '') > time;
const coordinatorIdle = (line: LastSeen, run: RefreshRunRecord): boolean =>
  promptStateOf(line, 'required') === 'prompt' && (!run.coordinatorPane || (line[keys.event] === 'Stop' && eventAfter(line, run.startedAtMs)));

const confirmCoordinator = async (
  deps: Deps, target: RefreshTarget, pane: LiveCoordinatorPane, launchedAt: number,
): Promise<CliResult<void>> => {
  const node = nodeOf(target);
  for (let check = 0; check < launchConfirm.attempts; check += 1) {
    await deps.sleep(launchConfirm.intervalMs);
    const current = await readCoordinatorPane(deps, node);
    if (!current.ok) return current;
    if (current.value?.paneId !== pane.paneId || current.value.dead || current.value.pid === pane.pid) {
      return failure(`the ${roles.coordinator} pane did not start again`);
    }
    const seen = await readOwnCoordinatorSession(deps, target.home);
    if (!seen.ok) return seen;
    if (seen.value.state !== 'valid' || !eventAfter(seen.value.line, launchedAt)) continue;
    const event = seen.value.line[keys.event];
    if (event === 'Notification' && await showsTrustQuestion(deps, pane.paneId)) return coordinatorQuestion(pane.paneId, target);
    if (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'Stop' || event === 'Notification') return ok(undefined);
  }
  return await showsTrustQuestion(deps, pane.paneId) ? coordinatorQuestion(pane.paneId, target) : failure(`the ${roles.coordinator} resume or its continue line was not confirmed`);
};

const respawnCoordinator = async (
  deps: Deps, target: RefreshTarget, pane: LiveCoordinatorPane, words: readonly string[],
): Promise<CliResult<void>> => {
  const args = respawnPaneArgs(pane.paneId, layoutOf(target.home).coordinatorDir, words);
  if (!args.ok) return failure(args.error);
  const launchedAt = deps.now().getTime();
  const spawned = await tmuxStep(deps, args.value);
  return spawned.ok ? confirmCoordinator(deps, target, pane, launchedAt) : spawned;
};

/** Stop and respawn only the original coordinator pane. Null means it is not yet idle. */
export const actCoordinator = async (deps: Deps, request: RefreshRequest): Promise<CliResult<RefreshOutcome | null>> => {
  const { home, config, token } = request;
  const node = nodeOf(request);
  const own = await readOwnRefreshRun(deps, home, token);
  if (!own.ok) return own;
  const { quiet, notices } = collectNotices(deps);
  const fault = (error: CliError) => ok(withNotices(sessionFault(roles.coordinator, node, error, START), [...notices]));
  const skip = (message: string) => ok(withNotices(skippedRefresh(roles.coordinator, node, { message }), [...notices]));
  const pane = await requireCoordinatorPane(quiet, home, config, AGAIN);
  if (!pane.ok) return fault(pane.error);
  const seen = await readLiveCoordinator(quiet, home, pane.value.pid);
  if (!seen.ok) return skip(seen.error.message);
  if (seen.value.state === 'unknown') return skip(seen.value.reason);
  if (!coordinatorIdle(seen.value.line, own.value)) return ok(null);
  const path = restartPath(pane.value.startCommand, home);
  if (!path.ok) return fault(path.error);
  const proxy = await chooseProxy(quiet, config, sessionProxyWish(config, AGAIN));
  if (!proxy.ok) return fault(proxy.error);
  const launchDeps = { ...quiet, env: { ...quiet.env, [env.path]: path.value } };
  const wordsFor = (resumeId: string | null) => coordinatorLaunchWords(launchDeps, {
    home, config, proxyBaseUrl: proxy.value.baseUrl, resumeId, prompt: refreshText.continue,
  });
  const words = await wordsFor(seen.value.sessionId);
  if (!words.ok) return fault(words.error);
  // Both launches are ready before the stop, so a fault of their words stops nothing.
  const newWords = await wordsFor(null);
  if (!newWords.ok) return fault(newWords.error);
  const marked = await saved(quiet, request, { kind: 'acting', role: roles.coordinator, id: node });
  if (!marked.ok) return marked;
  const current = await requireCoordinatorPane(quiet, home, config, AGAIN);
  if (!current.ok) return skip(current.error.message);
  if (current.value.paneId !== pane.value.paneId || current.value.pid !== pane.value.pid ||
      current.value.startCommand !== pane.value.startCommand) {
    return skip(`the ${roles.coordinator} pane changed before the stop`);
  }
  const latest = await readLiveCoordinator(quiet, home, current.value.pid);
  if (!latest.ok) return skip(latest.error.message);
  if (latest.value.state === 'unknown') return skip(latest.value.reason);
  if (!coordinatorIdle(latest.value.line, marked.value)) {
    const cleared = await saved(quiet, request, { kind: 'clear-acting' });
    return cleared.ok ? ok(null) : cleared;
  }
  if (latest.value.sessionId !== seen.value.sessionId) return skip(`the ${roles.coordinator} session id changed before the stop`);
  const recoveryFault = (error: CliError) => sessionFault(roles.coordinator, node,
    hasCode(error, trustQuestionWait) ? error : { ...error, hint: refreshCoordinatorRemedy }, refreshCoordinatorRemedy);
  const stopped = await terminatePane(quiet, current.value, commands.start);
  if (!stopped.ok) return ok(withNotices(recoveryFault(stopped.error), [...notices]));
  // The session can save its conversation until it ends, so the search comes after the stop.
  const { resumeId, warning } = await chooseConversation(quiet, { home, workerId: null, line: latest.value.line });
  if (warning !== null) quiet.warn(warning);
  const launchWords = resumeId === null ? newWords.value : words.value;
  const launched = await respawnCoordinator(quiet, request, pane.value, launchWords);
  const outcome = launched.ok ? running(roles.coordinator, node, resumeId) : recoveryFault(launched.error);
  const launchNotices = proxy.value.warning === undefined ? [] : [proxy.value.warning];
  return ok(withNotices(outcome, [...launchNotices, ...notices]));
};

/** A refresh reports through its record only. The caller pane never supplies a target or veto. */
const quietDeps = (deps: Deps, warn: Deps['warn'] = () => undefined): Deps =>
  ({ ...deps, env: { ...deps.env, [env.tmuxPane]: undefined }, warn });

const collectNotices = (deps: Deps) => {
  const notices = new Set<string>();
  const quiet = quietDeps(deps, (note) => {
    if (notices.size < refreshNoticeLimit) notices.add(faultText(note));
  });
  return { quiet, notices };
};

const waitForPoll = async (deps: Deps, deadline: number, poll: number): Promise<boolean> => {
  const left = deadline - deps.now().getTime();
  if (left <= 0 || poll >= MAX_SLEEPS) return false;
  await deps.sleep(Math.min(left, refreshWait.intervalMs));
  return true;
};

const runWorkers = async (
  deps: Deps, request: RefreshRequest, deadline: number, workerIds: readonly string[],
): Promise<CliResult<RefreshRunRecord>> => {
  let pending = workerIds;
  for (let poll = 0; poll <= MAX_SLEEPS; poll += 1) {
    const own = await readOwnRefreshRun(deps, request.home, request.token);
    if (!own.ok) return own;
    const checked = await pollOnce(deps, request, pending);
    if (!checked.ok) return checked;
    const next: string[] = [];
    for (const { id, ready, skip } of checked.value.workers) {
      if (skip === undefined && (!ready || deps.now().getTime() > deadline)) {
        next.push(id);
        continue;
      }
      const acted = skip === undefined ? await actWorker(deps, request, id, checked.value.panes) : ok(skip);
      if (!acted.ok) return acted;
      if (acted.value === null) {
        next.push(id);
        continue;
      }
      const recorded = await saved(deps, request, { kind: 'outcome', outcome: acted.value });
      if (!recorded.ok) return recorded;
    }
    pending = next;
    if (pending.length === 0 || !await waitForPoll(deps, deadline, poll)) break;
  }
  for (const id of pending) {
    const recorded = await saved(deps, request, { kind: 'outcome', outcome: idleFault(roles.worker, id) });
    if (!recorded.ok) return recorded;
  }
  return readOwnRefreshRun(deps, request.home, request.token);
};

const runCoordinator = async (deps: Deps, request: RefreshRequest, deadline: number): Promise<CliResult<RefreshRunRecord>> => {
  const node = nodeOf(request);
  for (let poll = 0; poll <= MAX_SLEEPS; poll += 1) {
    const own = await readOwnRefreshRun(deps, request.home, request.token);
    if (!own.ok) return own;
    const panes = await readRunningPanes(deps, request);
    if (!panes.ok) return panes;
    if (deps.now().getTime() <= deadline) {
      const acted = await actCoordinator(deps, request);
      if (!acted.ok) return acted;
      if (acted.value !== null) return saved(deps, request, { kind: 'outcome', outcome: acted.value });
    }
    if (!await waitForPoll(deps, deadline, poll)) break;
  }
  return saved(deps, request, { kind: 'outcome', outcome: idleFault(roles.coordinator, node) });
};

const runClaimed = async (deps: Deps, request: RefreshRequest, run: RefreshRunRecord): Promise<CliResult<RefreshRunRecord>> => {
  const workerDeadline = run.deadlines.workerMs;
  if (workerDeadline === null) return failure(`the ${roles.worker} refresh wait has no deadline`, RESULT);
  const workers = await runWorkers(deps, request, workerDeadline, run.workerIds);
  if (!workers.ok) return workers;
  if (!workers.value.outcomes.some(({ role, status }) => status === 'trust-wait' || (role === roles.coordinator && status === 'skipped'))) {
    const waiting = await saved(deps, request, { kind: 'wait-coordinator' });
    if (!waiting.ok) return waiting;
    const coordinatorDeadline = waiting.value.deadlines.coordinatorMs;
    if (coordinatorDeadline === null) return failure(`the ${roles.coordinator} refresh wait has no deadline`, RESULT);
    const coordinator = await runCoordinator(deps, request, coordinatorDeadline);
    if (!coordinator.ok) return coordinator;
  }
  return saved(deps, request, { kind: 'done' });
};

/** Claim once, run both phases and save the terminal record. A detached caller exits zero without printing it. */
export const runRefresh = async (deps: Deps, request: RefreshRequest): Promise<CliResult<RefreshRunRecord>> => {
  const quiet = quietDeps(deps);
  const claimed = await claimRefreshRun(quiet, request.home, request.token);
  if (!claimed.ok) return claimed;
  const result = await runClaimed(quiet, request, claimed.value);
  if (result.ok) return result;
  const fault: RefreshFault = { warning: faultText(result.error.message), remedy: faultText(result.error.hint ?? RESULT) };
  const failed = await saved(quiet, request, { kind: 'failed', fault });
  if (failed.ok) return failed;
  const current = await readRefreshRun(quiet, request.home);
  if (current.ok && current.value?.token === request.token && current.value.state === 'cancelled') return ok(current.value);
  return failed;
};

/** The foreground command uses the record, not the detached runner exit, for its verdict. */
export const refreshExitCode = (run: RefreshRunRecord): 0 | 1 | 3 => {
  if (run.state !== 'done' || run.fault !== null || run.outcomes.some(({ status }) => status === 'fault' || status === 'skipped')) return 1;
  return run.outcomes.some(({ status }) => status === 'trust-wait') ? 3 : 0;
};
