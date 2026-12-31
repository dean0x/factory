import { failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import type { CommandOutput, OutLine } from '../cli/output.js';
import { loadConfig } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { ok } from '../core/result.js';
import { ADD_DIR_FLAG } from '../launch/argv.js';
import { runnerWindowArgs, runnerWindowExitArgs, type PaneRow } from '../launch/tmux.js';
import { tmuxStep } from '../launch/tmux-run.js';
import {
  commands, commandText, env, flags, flagText, lastSeen, program,
  refreshText, refreshWait, refreshWords, roles, schemaIds,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { recoverableSessionOf } from '../workers/conversation.js';
import { promptStateOf, readOwnCoordinatorSession, readOwnLastSeen, type LastSeen } from '../workers/last-seen.js';
import { lostLine, runsInside, workersWithPanes } from '../workers/lifecycle.js';
import { readCoordinatorPane, readPanes, requireCoordinatorPane } from '../workers/panes.js';
import {
  cancelRefreshRun, cleanRefreshText, failUnclaimedRefreshRun, readRefreshRun, refreshActingRemedy, refreshResultCommand, refreshRunIsLive, scheduleRefreshRun, skippedRefresh,
  type RefreshCaller, type RefreshFault, type RefreshOutcome, type RefreshRole, type RefreshRunRecord, type RefreshWorkerPlan,
} from '../workers/refresh-record.js';
import { showsTrustQuestion } from '../workers/confirm.js';
import { requireWorkerFolder } from '../workers/folder.js';
import { withOwnProxies } from '../workers/launch.js';
import { refreshExitCode, runRefresh, type RefreshTarget } from '../workers/refresh-run.js';
import { readWorkerRecord } from '../workers/registry.js';
import { readLiveCoordinator, readLiveSession } from '../workers/session-checks.js';
import { prepareRoot, renderRoleBlocks } from './launch-checks.js';
import { coordinatorLaunchWords, renderStartFiles } from './start.js';

const REFRESH = commandText(commands.refresh);
const CANCEL = commandText(`${commands.refresh} ${flagText(flags.cancel)}`);
const SHOW_RESULT = `Run "${refreshResultCommand}" to see the last refresh run.`;
const RETRY = `Run "${REFRESH}" again.`;
const END_WARNING = 'The background tasks, crons and watches of each restarted session end.';
const INPUT_WARNING = 'Refresh cannot see unsent drafts or menus that send no hook event.';
const INPUT_ADVICE = 'Save drafts before refresh. Do not type in the panes until it ends.';
const CLAIM_FAULT = 'the refresh runner did not claim its token in time';

export interface RefreshOptions {
  readonly home: string | undefined;
  readonly dryRun: boolean;
  readonly result: boolean;
  readonly cancel: boolean;
  readonly runner: string | undefined;
}

type PlanState = typeof refreshWords.idle | 'busy' | 'waits' | 'unknown';

interface PlanRow {
  readonly id: string;
  readonly role: RefreshRole;
  readonly pane: string;
  readonly state: PlanState;
  readonly resume: 'owned' | 'missing';
  readonly skip?: RefreshFault;
}

interface RefreshPlan extends RefreshCaller {
  readonly rows: readonly PlanRow[];
  readonly folderQuestions: number;
}

const workerPlanOf = (rows: readonly PlanRow[]): RefreshWorkerPlan => {
  const workerIds: string[] = [];
  const skipped: RefreshWorkerPlan['skipped'][number][] = [];
  for (const { id, role, skip } of rows) {
    if (skip !== undefined) skipped.push({ role, id, status: 'skipped', ...skip });
    else if (role === roles.worker) workerIds.push(id);
  }
  return { workerIds, skipped };
};

const skipNotice = ({ warning, remedy }: RefreshFault): string => `${warning} ${remedy}`;
const text = (line: string): OutLine => ({ level: 'text', text: line });
const output = (lines: readonly OutLine[], fields: Readonly<Record<string, unknown>>, exitCode = 0, warnings: readonly string[] = []): CommandOutput =>
  ({ lines, json: { ...fields, schema: schemaIds.refresh }, warnings, failed: exitCode !== 0, exitCode });

const stateOf = (line: LastSeen): PlanState => {
  const state = promptStateOf(line, 'required');
  return state === 'prompt' ? refreshWords.idle : state ?? 'unknown';
};

/** A session with unknown state stays as it is, and the run goes on with the others. */
const skipOf = (row: Omit<PlanRow, 'skip'>, error: CliError): PlanRow => {
  const { warning, remedy } = skippedRefresh(row.role, row.id, error);
  return { ...row, skip: { warning, remedy } };
};

/** The row of one worker with a live pane. A worker with no pane, no record, no folder or no session id gets a row with `skip`. */
const checkWorker = async (deps: Deps, { home }: RefreshTarget, panes: readonly PaneRow[], id: string): Promise<PlanRow> => {
  const live = panes.flatMap((row) => (row.worker === id && !row.dead ? [row] : []));
  const row = { id, role: roles.worker, pane: live.map(({ paneId }) => paneId).join(', '), state: 'unknown', resume: 'missing' } as const;
  const record = await readWorkerRecord(deps, home, id);
  if (!record.ok) return skipOf(row, record.error);
  if (record.value.state === 'absent') return skipOf(row, failure('it has no record').error);
  if (record.value.state === 'invalid') return skipOf(row, failure(`its record is not valid: ${record.value.reason}`).error);
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return skipOf(row, seen.error);
  if (seen.value.state !== 'valid') {
    const saved = await recoverableSessionOf(deps, { home, workerId: id });
    return skipOf(row, saved.state === 'recoverable' ? lostLine(id).error : failure(`it has no session id: ${seen.value.reason}`).error);
  }
  const owned = { ...row, resume: 'owned' } as const;
  const [pane, ...others] = live;
  if (pane === undefined || others.length > 0) return skipOf(owned, failure(`it has ${live.length} live panes`).error);
  const folder = await requireWorkerFolder(deps, record.value.record, commands.refresh);
  if (!folder.ok) return skipOf(owned, folder.error);
  const current = await readLiveSession(deps, { home, workerId: id, pid: pane.pid, again: commands.refresh });
  if (!current.ok) return skipOf(owned, current.error);
  if (current.value.state === 'unknown') return skipOf(owned, failure(current.value.reason).error);
  return { ...owned, state: stateOf(current.value.line) };
};

/** Read the same facts in the same order for both forms. No change or question belongs here. */
const checkSession = async (deps: Deps, target: RefreshTarget): Promise<CliResult<RefreshPlan | null>> => {
  const { home, config } = target;
  const node = config.core.node.id;
  const listed = await readPanes(deps, node, home, REFRESH);
  if (!listed.ok) return listed;
  if (listed.value === null) return ok(null);
  const panes = listed.value;
  const ids = workersWithPanes(panes.filter(({ dead }) => !dead));
  const rows: PlanRow[] = [];
  for (const id of ids) {
    rows.push(await checkWorker(deps, target, panes, id));
  }

  const pane = await requireCoordinatorPane(deps, home, config, commands.refresh);
  if (!pane.ok) return pane;
  const record = await readRefreshRun(deps, home);
  if (!record.ok) return record;
  if (record.value !== null) {
    const live = await refreshRunIsLive(deps, record.value);
    if (!live.ok) return live;
    if (live.value) return failure('a refresh run is already live', `Run "${refreshResultCommand}" to see it, or "${CANCEL}" to cancel it.`);
  }
  const caller = runsInside(deps, panes) ? 'pane' : 'terminal';
  const coordinatorPane = caller === 'pane' && deps.env[env.tmuxPane] === pane.value.paneId;
  if (caller === 'pane' && deps.programArgv.length !== 2) {
    return failure(`${program} cannot find its program for the refresh runner window`, `Run "${REFRESH}" from outside the tmux session.`);
  }
  const workerQuestions = 2 * rows.filter(({ skip }) => skip === undefined).length;
  const row = { role: roles.coordinator, id: node, pane: pane.value.paneId, state: 'unknown', resume: 'missing' } as const;
  const seen = await readLiveCoordinator(deps, home, pane.value.pid);
  const current = seen.ok ? seen.value : { state: 'unknown' as const, reason: seen.error.message };
  if (current.state === 'unknown') {
    const session = await readOwnCoordinatorSession(deps, home);
    const resume = session.ok && session.value.state === 'valid' ? 'owned' : 'missing';
    rows.push(skipOf({ ...row, resume }, failure(current.reason).error));
    return ok({ caller, coordinatorPane, rows, folderQuestions: workerQuestions });
  }
  const launch = await coordinatorLaunchWords(deps, {
    home, config, proxyBaseUrl: null, resumeId: current.sessionId, prompt: refreshText.continue,
  });
  if (!launch.ok) return launch;
  // Each launch can ask about its cwd. The coordinator can also ask about each of its project folders.
  const folderQuestions = workerQuestions + 1 + launch.value.filter((word) => word === ADD_DIR_FLAG).length;
  rows.push({ ...row, state: stateOf(current.line), resume: 'owned' });
  return ok({ caller, coordinatorPane, rows, folderQuestions });
};

/** Collect launch notices as data. This check does not write, ask a question or act on a pane. */
const checkPlan = async (deps: Deps, home: string, registry: RecipeRegistry) => {
  const warnings: string[] = [];
  const collecting: Deps = { ...deps, warn: (note) => warnings.push(note) };
  const prepared = await prepareRoot(collecting, home, registry);
  if (!prepared.ok) return prepared;
  const { config } = prepared.value;
  const target = { home, config };
  const plan = await checkSession(collecting, target);
  if (!plan.ok) return plan;
  const skips = plan.value?.rows.flatMap(({ skip }) => skip === undefined ? [] : [skipNotice(skip)]) ?? [];
  return ok({ prepared: prepared.value, target, plan: plan.value, notices: [...warnings, ...skips] });
};

const dryOutput = (plan: RefreshPlan, warnings: readonly string[]): CommandOutput => {
  const { caller, coordinatorPane, rows, folderQuestions } = plan;
  const publicRows = rows.map(({ skip, ...row }) => skip === undefined ? row : { ...row, skip: skipNotice(skip) });
  let order = 0;
  return output([
    text('Dry run: no file changes and no session restarts.'),
    text(`Caller: ${caller}${coordinatorPane ? ` (${roles.coordinator})` : ''}`),
    text(`Idle wait: ${refreshWait.idleCapMs / 60_000} min per phase; check every ${refreshWait.intervalMs / 1000} s.`),
    text(`Runner claim wait: ${refreshWait.claimChecks * refreshWait.claimIntervalMs / 1000} s.`),
    text(`Folder questions: up to ${folderQuestions}.`),
    ...rows.map(({ role, id, pane, state, resume, skip }) => {
      const position = skip === undefined ? `${++order}. ` : '';
      return text(`${position}${role} ${id}: pane ${pane}; ${state}; resume id ${resume}${skip === undefined ? '' : '; skip'}`);
    }),
    { level: 'warn', text: END_WARNING },
    { level: 'warn', text: INPUT_WARNING },
    { level: 'warn', text: INPUT_ADVICE },
  ], { dryRun: true, ...plan, rows: publicRows, idleCapMs: refreshWait.idleCapMs, pollMs: refreshWait.intervalMs, warnings: [END_WARNING, INPUT_WARNING, INPUT_ADVICE, ...warnings] }, 0, warnings);
};

const sessionKey = ({ role, id }: { readonly role: RefreshRole; readonly id: string }): string => `${role} ${id}`;

/** The live pane of a session of the run, or null for no such pane or more than one. */
const livePaneOf = async (deps: Deps, panes: readonly PaneRow[], { role, id }: RefreshOutcome, session: string) => {
  if (role === roles.coordinator) {
    const pane = await readCoordinatorPane(deps, session);
    return pane.ok && pane.value !== null && !pane.value.dead ? pane.value : null;
  }
  const [pane, ...others] = panes.flatMap((row) => (row.worker === id && !row.dead ? [row] : []));
  return pane === undefined || others.length > 0 ? null : pane;
};

/** True when the live session wrote an event that comes only after the folder question. A read that fails is no answer. */
const isAnswered = async (deps: Deps, home: string, panes: readonly PaneRow[], outcome: RefreshOutcome, session: string): Promise<boolean> => {
  const pane = await livePaneOf(deps, panes, outcome, session);
  if (pane === null) return false;
  const seen = outcome.role === roles.coordinator
    ? await readLiveCoordinator(deps, home, pane.pid)
    : await readLiveSession(deps, { home, workerId: outcome.id, pid: pane.pid, again: commands.refresh });
  if (!seen.ok || seen.value.state !== 'valid') return false;
  const event = seen.value.line[lastSeen.keys.event];
  if (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'Stop') return true;
  return event === 'Notification' && !(await showsTrustQuestion(deps, pane.paneId));
};

/** The sessions of the run that waited at a folder question and run now. The record keeps what the run saw. */
const answeredSessions = async (deps: Deps, home: string, record: RefreshRunRecord, registry: RecipeRegistry): Promise<ReadonlySet<string>> => {
  const waits = record.outcomes.filter(({ status }) => status === 'trust-wait');
  if (waits.length === 0) return new Set();
  const config = await loadConfig(deps, home, registry);
  if (!config.ok) return new Set();
  const session = config.value.core.node.id;
  const panes = await readPanes(deps, session, home, refreshResultCommand);
  if (!panes.ok || panes.value === null) return new Set();
  const answered = new Set<string>();
  for (const outcome of waits) {
    if (await isAnswered(deps, home, panes.value, outcome, session)) answered.add(sessionKey(outcome));
  }
  return answered;
};

/** Project public fields. The record itself must never go to the output renderer. */
const resultOutput = (
  record: RefreshRunRecord, missedClaim: boolean, answered: ReadonlySet<string> = new Set(),
): CommandOutput => {
  const { runId, caller, actingRole, token } = record;
  const state = missedClaim ? 'failed' : record.state;
  const clean = (line: string) => cleanRefreshText(line, token);
  const acting = record.acting === null ? null : clean(record.acting);
  const cleanFault = (fault: { readonly warning: string; readonly remedy: string }) => ({ warning: clean(fault.warning), remedy: clean(fault.remedy) });
  const fault = missedClaim ? { warning: CLAIM_FAULT, remedy: RETRY } : record.fault === null ? null : cleanFault(record.fault);
  const outcomes = record.outcomes.map(({ role, id, status, notices, ...detail }) => ({
    role, id: clean(id), status,
    ...(notices === undefined ? {} : { notices: notices.map(clean) }),
    ...('warning' in detail ? cleanFault(detail) : {}),
    ...(answered.has(sessionKey({ role, id })) ? { answered: true } : {}),
  }));
  // A worker at a folder question ends the run before the coordinator phase.
  const coordinatorLeft = record.state === 'done' && record.outcomes.some(({ status }) => status === 'trust-wait') &&
    !record.outcomes.some(({ role }) => role === roles.coordinator);
  const lines: OutLine[] = [text(`Refresh ${runId}: ${state}`)];
  for (const outcome of outcomes) {
    const session = `${outcome.role} ${outcome.id}`;
    if (outcome.answered === true) lines.push(text(`${session}: the folder question is answered, and the session runs again.`));
    else if (outcome.warning === undefined) lines.push(text(`${session}: ${outcome.status}`));
    else if (outcome.status === 'skipped') lines.push(text(`${outcome.warning} ${outcome.remedy}`));
    else lines.push(text(`${session}: ${outcome.warning} ${outcome.remedy}`));
    for (const notice of outcome.notices ?? []) lines.push(text(`${session}: ${notice}`));
  }
  if (coordinatorLeft) lines.push(text(`The ${roles.coordinator} is not restarted. When no folder question is open, run "${REFRESH}" again.`));
  if (fault !== null) lines.push(text(`${fault.warning}. ${fault.remedy}`));
  if (acting !== null) lines.push(text(`acting: ${actingRole} ${acting}. ${clean(refreshActingRemedy(record))}`));
  const open = record.outcomes.filter((outcome) => !answered.has(sessionKey(outcome)));
  const exitCode = coordinatorLeft ? refreshExitCode(record) : refreshExitCode({ ...record, outcomes: open });
  return output(lines, { runId, caller, state, acting, actingRole, outcomes, fault, warnings: [] }, exitCode);
};

/** Use the same absolute program words as the board pane. Do not repeat tmux diagnostics that can contain the token. */
const startRunner = async (deps: Deps, { home, config }: RefreshTarget, run: RefreshRunRecord): Promise<CliResult<CommandOutput>> => {
  const args = runnerWindowArgs({
    id: config.core.node.id, cwd: home, path: deps.env[env.path] ?? '',
    command: [...deps.programArgv, commands.refresh, flagText(flags.runner), run.token, flagText(flags.home), home],
  });
  if (!args.ok) return failure('cannot build the refresh runner window command', SHOW_RESULT);
  const window = await tmuxStep(deps, args.value);
  if (!window.ok) return failure('cannot start the refresh runner window', SHOW_RESULT);
  const exit = await tmuxStep(deps, runnerWindowExitArgs(window.value.trim()));
  if (!exit.ok) return failure('cannot set the exit option of the refresh runner window', SHOW_RESULT);
  const acknowledged = () => ok(output(
    [text(`SCHEDULED: ${run.runId}. ${SHOW_RESULT}`)], { runId: run.runId, state: 'scheduled', warnings: [END_WARNING, INPUT_ADVICE] },
  ));
  for (let check = 0; check <= refreshWait.claimChecks; check += 1) {
    const read = await readRefreshRun(deps, home);
    if (!read.ok) return read;
    if (read.value?.runId !== run.runId || read.value.token !== run.token || read.value.state === 'cancelled') {
      return failure(CLAIM_FAULT, SHOW_RESULT);
    }
    if (read.value.runner !== null) return acknowledged();
    const left = run.deadlines.claimMs - deps.now().getTime();
    if (check === refreshWait.claimChecks || left <= 0) break;
    await deps.sleep(Math.min(left, refreshWait.claimIntervalMs));
  }
  const failed = await failUnclaimedRefreshRun(deps, home, run.token, { warning: CLAIM_FAULT, remedy: RETRY });
  if (!failed.ok) return failed;
  if (failed.value.runner !== null && failed.value.state !== 'cancelled') return acknowledged();
  return failure(CLAIM_FAULT, SHOW_RESULT);
};

const runDetached = async (deps: Deps, home: string, token: string, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const read = await readRefreshRun(deps, home);
  if (!read.ok) return read;
  if (read.value?.state !== 'scheduled' || read.value.token !== token || deps.now().getTime() >= read.value.deadlines.claimMs) {
    return failure('the refresh runner does not own a live token', SHOW_RESULT);
  }
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const ran = await runRefresh(deps, { home, config: await withOwnProxies(deps, home, loaded.value), token });
  return ran.ok ? ok(output([], {})) : ran;
};

export const runRefreshCommand = async (deps: Deps, options: RefreshOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const modes = [options.dryRun, options.result, options.cancel, options.runner !== undefined];
  if (modes.filter(Boolean).length > 1) return usageError('refresh takes only one form at a time', `Run "${REFRESH} ${flagText(flags.help)}".`);
  const located = await locateHomeFolder(deps, options.home, commands.refresh);
  if (!located.ok) return located;
  const home = located.value;
  if (options.runner !== undefined) return runDetached(deps, home, options.runner, registry);
  if (options.cancel) {
    const cancelled = await cancelRefreshRun(deps, home);
    return cancelled.ok ? ok(output([text(`Refresh ${cancelled.value.runId}: cancelled`)], { runId: cancelled.value.runId, state: 'cancelled' })) : cancelled;
  }
  if (options.result) {
    const read = await readRefreshRun(deps, home);
    if (!read.ok) return read;
    if (read.value === null) return ok(output([text('There is no refresh run record.')], { state: 'absent' }));
    const missedClaim = read.value.state === 'scheduled' && deps.now().getTime() >= read.value.deadlines.claimMs;
    return ok(resultOutput(read.value, missedClaim, await answeredSessions(deps, home, read.value, registry)));
  }
  const checked = await checkPlan(deps, home, registry);
  if (!checked.ok) return checked;
  const { plan, target, prepared: { config, launchNotes }, notices } = checked.value;
  if (plan === null) return ok(output([text(`The tmux session ${config.core.node.id} does not exist; nothing runs.`)], { state: 'absent' }));
  if (options.dryRun) return ok(dryOutput(plan, [...notices, ...launchNotes]));
  const renderCoordinator = plan.rows.some(({ role, skip }) => role === roles.coordinator && skip === undefined);
  const rendered = renderCoordinator ? await renderStartFiles(deps, home, config, commands.refresh)
    : await renderRoleBlocks(deps, home, config, false);
  if (!rendered.ok) return rendered;
  for (const note of [END_WARNING, INPUT_ADVICE, ...notices]) deps.warn(note);
  const scheduled = await scheduleRefreshRun(
    deps, home, { caller: plan.caller, coordinatorPane: plan.coordinatorPane }, workerPlanOf(plan.rows),
  );
  if (!scheduled.ok) return scheduled;
  if (plan.caller === 'pane') return startRunner(deps, target, scheduled.value);
  const ran = await runRefresh(deps, { ...target, token: scheduled.value.token });
  return ran.ok ? ok(resultOutput(ran.value, false)) : ran;
};
