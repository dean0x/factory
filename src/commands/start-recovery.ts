import { asSentence, failure, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import type { TmuxArgs } from '../launch/tmux.js';
import {
  commandLines, commands, commandText, openSessionText, places, program, recoveryText, roles, tmuxNames,
} from '../names.js';
import { coordinatorWaitWarning, showsTrustQuestion, watchCoordinator, type LaunchLook } from '../workers/confirm.js';
import { withOwnProxies, type ProxyAnswers } from '../workers/launch.js';
import { readCoordinatorPane } from '../workers/panes.js';
import {
  claimRecovery,
  readSessionFacts,
  recoverWorkers,
  recoveryEndLine,
  sessionTurn,
  type ClaimedRun,
  type Ending,
  type RecoveryRequest,
  type RecoveryRun,
  type RunClaim,
  type RunRequest,
  type SessionRead,
} from '../workers/recovery.js';
import { coordinatorNow, openSessionsNow, runStateOf, workersNow } from '../workers/recovery-now.js';
import { paneSessionLine, type OpenSession, type PaneSession, type RunState } from '../workers/recovery-open.js';
import {
  finishRecoveryRun,
  openRecoveryRows,
  readRecoveryRun,
  recoveryRowOf,
  updateRecoveryRow,
  type RecoveryOwner,
  type RecoveryRecord,
  type RecoveryRow,
} from '../workers/recovery-record.js';
import { listWorkerRecords } from '../workers/registry.js';
import { stateTrackedReason } from './root-content.js';

/**
 * The recovery record in `start` and `reboot` (design 4.11): the claim before a new session or the first stop, the row of the
 * coordinator around its pane, the end of the run, and the open sessions that a second start finishes. The start of a new
 * session is one path for a run with a record and for a run with none.
 */

/** Resume the workers. A list of the workers that can not be read is one warning, and the value is null. */
const resumeWorkers = async (deps: Deps, request: RecoveryRequest): Promise<RecoveryRun | null> => {
  const recovered = await recoverWorkers(deps, request);
  if (recovered.ok) return recovered.value;
  deps.warn(`The ${roles.worker}s are not resumed: ${recovered.error.message}. ${recovered.error.hint ?? ''}`.trimEnd());
  return null;
};

/** The sessions that a command has a part in, and how it claims the record for them. */
interface SessionClaimRequest extends Pick<RunRequest, 'command' | 'sessionRuns' | 'noContinue'> {
  readonly home: string;
  /** The id of the coordinator, which is the id of the node. Absent: the run has no part in the coordinator. */
  readonly coordinatorId?: string;
  /** The id that the pointer of the coordinator holds and that the new conversation replaces: no worker resumes it. */
  readonly formerCoordinatorId?: string;
  /** The ids of the recorded workers, from a list that the caller read. Absent: the claim reads the list. */
  readonly workerIds?: readonly string[];
}

/** The ids of the recorded workers. */
const listWorkerIds = async (deps: Deps, home: string): Promise<CliResult<readonly string[]>> => {
  const listed = await listWorkerRecords(deps, home);
  return listed.ok ? ok(listed.value.workers.map(({ id }) => id)) : listed;
};

/**
 * Read each session and take the record. Null is a run with no record: it sends no line and stores nothing, and one warning
 * says why. So is a run whose workers cannot be listed: a record with no row for a worker would leave that worker out of the run.
 */
const claimSessions = async (
  deps: Deps, { command, home, coordinatorId, sessionRuns, noContinue, formerCoordinatorId, workerIds }: SessionClaimRequest,
): Promise<RunClaim | null> => {
  const noRecord = (reason: string): null => {
    deps.warn(asSentence(`This ${command} sends no line to a session, because ${reason}`));
    return null;
  };
  // This check comes before each read of the files that a tracked state folder could hold.
  const untrusted = await stateTrackedReason(deps, home);
  if (untrusted !== null) return noRecord(untrusted);
  const listed = workerIds === undefined ? await listWorkerIds(deps, home) : ok(workerIds);
  if (!listed.ok) return noRecord(`the ${roles.worker}s cannot be listed: ${listed.error.message}`);
  const owners: readonly RecoveryOwner[] = [
    ...(coordinatorId === undefined ? [] : [{ role: roles.coordinator, id: coordinatorId }]),
    ...listed.value.map((id) => ({ role: roles.worker, id })),
  ];
  const former = formerCoordinatorId === undefined ? {} : { formerCoordinatorId };
  const reads: SessionRead[] = [];
  for (const owner of owners) reads.push(await readSessionFacts(deps, { home, ...owner, ...former }));
  const claim = await claimRecovery(deps, home, { command, sessionRuns, noContinue, reads });
  return claim.ok ? claim.value : noRecord(`the recovery record cannot be written: ${claim.error.message}`);
};

export interface StartClaimRequest {
  readonly home: string;
  /** The id of the node, which is the id of the coordinator. */
  readonly nodeId: string;
  readonly noContinue: boolean;
  /** As in `SessionClaimRequest`. */
  readonly formerCoordinatorId?: string;
}

/**
 * The claim of `start` for a session that does not run (`claimSessions`). The failure is another run that still works: then
 * nothing starts.
 */
export const claimStart = async (
  deps: Deps, { nodeId, ...request }: StartClaimRequest,
): Promise<CliResult<ClaimedRun | null>> => {
  const claim = await claimSessions(deps, { ...request, command: commands.start, sessionRuns: false, coordinatorId: nodeId });
  if (claim === null) return ok(null);
  if (claim.kind === 'claimed') return ok(claim.run);
  return failure(
    `another ${commands.start} or ${commands.reboot} of this ${places.folder} is at work, so nothing starts`,
    `Wait until it ends, then run "${commandText(commands.start)}" again.`,
  );
};

/**
 * The claim of `reboot`, before its first stop (`claimSessions`). Without `coordinatorId`, the coordinator stays as it is.
 * `workerIds` is the list that `reboot` read for its checks, so no second read can fail. The failure is a run that still works,
 * or one that can not be checked while the session runs: then nothing stops and nothing starts.
 */
export const claimReboot = async (
  deps: Deps, request: Omit<SessionClaimRequest, 'command'>,
): Promise<CliResult<ClaimedRun | null>> => {
  const claim = await claimSessions(deps, { ...request, command: commands.reboot });
  if (claim === null) return ok(null);
  if (claim.kind === 'claimed') return ok(claim.run);
  const nothing = `so this ${commands.reboot} stops nothing and starts nothing`;
  return claim.checked
    ? failure(
        `another ${commands.start} or ${commands.reboot} of this ${places.folder} is at work, ${nothing}`,
        `Wait until it ends, then run "${commandText(commands.reboot)}" again.`,
      )
    // With no session, a check that fails does not stop the claim (`claimRecoveryRun`).
    : failure(
        `${program} cannot check if an earlier recovery still runs, ${nothing}`,
        `Run "${commandText(commands.shutdown)}", then run "${commandText(commands.start)}" in a terminal outside the tmux session.`,
      );
};

/** Run `body`, then mark the run as done, so the record is free for the next one. With no run, there is nothing to mark. */
export const finishing = async <T>(deps: Deps, home: string, run: ClaimedRun | null, body: () => Promise<T>): Promise<T> => {
  const result = await body();
  if (run !== null) {
    const finished = await finishRecoveryRun(deps, home, run.record.runner);
    if (!finished.ok) deps.warn(`The recovery record is not marked as done: ${asSentence(finished.error.message)}`);
  }
  return result;
};

/** The tmux calls that start the session, and the run of them. */
export interface SessionStart {
  readonly stepsFor: (resumeId: string | null, prompt?: string) => Promise<CliResult<readonly TmuxArgs[]>>;
  readonly run: (steps: readonly TmuxArgs[]) => Promise<CliResult<void>>;
}

/** The start of a new session. */
export interface NewStart {
  readonly home: string;
  readonly config: FactoryConfig;
  readonly answers: ProxyAnswers;
  /** The run that holds the record, or null for a run with no record: it sends no line and stores nothing. */
  readonly run: ClaimedRun | null;
  /** The pointer that a new coordinator replaces, so no worker resumes that conversation. With a run, its claim holds it. */
  readonly formerCoordinatorId?: string;
  readonly session: SessionStart;
}

/** What the start of a new session did. */
export interface BroughtUp {
  /** Null when the workers could not be listed. */
  readonly workers: RecoveryRun | null;
  /** How the recovery of the coordinator ended. */
  readonly coordinator: Ending;
  /** True when the pane of the coordinator does not run its program any more. */
  readonly ended: boolean;
}

/** A write of the row of the coordinator: it is written, another run holds the record, or nothing is written. */
const saveCoordinator = async (
  deps: Deps,
  { home, run }: NewStart,
  owner: RecoveryOwner,
  change: Parameters<typeof updateRecoveryRow>[4],
  after = '',
): Promise<'written' | 'not-owner' | 'failed'> => {
  if (run === null) return 'failed';
  const written = await updateRecoveryRow(deps, home, run.record.runner, owner, change);
  if (written.ok) return written.value.kind;
  deps.warn(`The recovery record is not up to date for the ${roles.coordinator}: ${asSentence(written.error.message)}${after}`);
  return 'failed';
};

/**
 * Start the session with the conversation and the line of the row. An owed line becomes `sent` in the record directly before the
 * first call. When that write fails, the coordinator gets no line. When another run holds the record, no session starts.
 */
const startCoordinator = async (
  deps: Deps, start: NewStart, owner: RecoveryOwner, row: RecoveryRow,
): Promise<CliResult<{ readonly launchedAt: Date; readonly sent: boolean }>> => {
  const line = row.line === 'owed' ? recoveryText.continueLine(row.lost) : undefined;
  const plain = await start.session.stepsFor(row.session_id);
  if (!plain.ok) return plain;
  const lined = line === undefined ? plain : await start.session.stepsFor(row.session_id, line);
  if (!lined.ok) return lined;
  const launchedAt = deps.now();
  const owed = line !== undefined;
  const change = { launched_at: launchedAt.toISOString(), ...(owed ? { line: 'sent' as const } : {}) };
  const saved = await saveCoordinator(deps, start, owner, change, owed ? ' It gets no line.' : '');
  if (saved === 'not-owner') {
    return failure(
      `another recovery of this ${places.folder} holds the record now, so the session does not start`,
      `Run "${commandText(commands.start)}" again when it ends.`,
    );
  }
  const sent = owed && saved === 'written';
  const started = await start.session.run(sent ? lined.value : plain.value);
  if (!started.ok) {
    await saveCoordinator(deps, start, owner, { result: 'not-back' });
    return started;
  }
  return ok({ launchedAt, sent });
};

interface CoordinatorLooked {
  readonly look: CliResult<LaunchLook>;
  /** Empty when the session has no coordinator pane. */
  readonly paneId: string;
}

/** Wait for the coordinator of the new session, before the person goes to it. */
const lookAtNewCoordinator = async (
  deps: Deps, { home, config }: NewStart, { launchedAt, sent }: { readonly launchedAt: Date; readonly sent: boolean },
): Promise<CoordinatorLooked> => {
  const pane = await readCoordinatorPane(deps, config.core.node.id);
  if (!pane.ok) return { look: pane, paneId: '' };
  if (pane.value === null) return { look: ok({ kind: 'ended', life: 'gone' }), paneId: '' };
  const { paneId } = pane.value;
  const look = await watchCoordinator(deps, {
    home, config, paneId, launchedAt: launchedAt.getTime(), ...(sent ? {} : { noLine: true as const }),
  });
  return { look, paneId };
};

/** How the recovery of the coordinator ended, from the last look at its pane. */
const coordinatorEnding = (
  { look, paneId }: CoordinatorLooked, { home, config }: NewStart, row: RecoveryRow, sent: boolean,
): Ending => {
  const running = (proven: boolean): Ending => {
    if (row.session_id === null) return { result: 'new' };
    return { result: 'back', line: !sent ? 'not-sent' : proven ? 'got' : 'unproven' };
  };
  if (!look.ok) return { result: 'not-back', warning: `The ${roles.coordinator} is not checked: ${asSentence(look.error.message)}` };
  const found = look.value;
  switch (found.kind) {
    case 'confirmed':
      return running(true);
    case 'folder-question':
    case 'dialog': {
      const dialog = found.kind === 'dialog';
      return { result: 'waits', dialog, paneId, warning: coordinatorWaitWarning(paneId, dialog, { home, config }) };
    }
    case 'not-yet':
      if (found.started) return running(false);
      return {
        result: 'not-back',
        warning:
          `The ${roles.coordinator} is not confirmed: the pane ${paneId} runs, but ${asSentence(found.reason)} ` +
          `Look at the window ${tmuxNames.windowView} of the session.`,
      };
    // The output names a coordinator that has ended, with the remedy.
    case 'ended':
      return { result: 'not-back', warning: null };
    default: {
      const unreachable: never = found;
      return unreachable;
    }
  }
};

/**
 * Make the session: the row of the coordinator, the session, the workers, then the look at the coordinator. The line about the
 * coordinator comes after the lines of the workers. With a run, the caller marks it as done (`finishing`).
 */
export const bringUpSession = async (deps: Deps, start: NewStart): Promise<CliResult<BroughtUp>> => {
  const { home, config, answers, run, formerCoordinatorId } = start;
  const owner = { role: roles.coordinator, id: config.core.node.id };
  const former = formerCoordinatorId === undefined ? {} : { formerCoordinatorId };
  // The read comes before the session: the hook of a new conversation replaces the pointer.
  const turn = await sessionTurn(deps, { home, run }, owner);
  if (turn === null) return failure(`the recovery record has no row for the ${roles.coordinator}`);
  const { row, planned } = turn;
  const launched = await startCoordinator(deps, start, owner, row);
  if (!launched.ok) return launched;
  const workers = await resumeWorkers(deps, { home, config, proxyAnswers: answers, run, ...former });
  const looked = await lookAtNewCoordinator(deps, start, launched.value);
  const ending = coordinatorEnding(looked, start, row, launched.value.sent);
  await saveCoordinator(deps, start, owner, { result: ending.result });
  for (const warning of planned.warnings) deps.warn(warning);
  deps.note(recoveryEndLine(`The ${roles.coordinator}`, row, planned.reason, ending));
  if (ending.result === 'not-back' && ending.warning !== null) deps.warn(ending.warning);
  return ok({ workers, coordinator: ending, ended: looked.look.ok && looked.look.value.kind === 'ended' });
};

/** The workers that did not come back, for `comeBackExit`. Workers that could not be listed count as one. */
export const absentWorkers = (workers: RecoveryRun | null): readonly boolean[] =>
  workers === null
    ? [false]
    : [...workers.report.failed.map((id) => workers.waits.includes(id)), ...workers.noId.map(() => false)];

/** A `start` that finds its session running. */
export interface RunningRequest {
  readonly home: string;
  readonly config: FactoryConfig;
  readonly answers: ProxyAnswers;
  readonly noContinue: boolean;
}

export interface RunningStart extends RunningRequest {
  /** The recorded workers with no live pane and no stop mark. */
  readonly idle: readonly string[];
  /** True when the program of the coordinator pane has ended, or the session has no coordinator pane. */
  readonly coordinatorEnded: boolean;
}

/** What `start` did with the open sessions of the record, for a session that runs already. */
export interface SecondStart {
  /** The workers that this run had a part in, by their rows. */
  readonly planned: readonly string[];
  /** The open workers that another run starts now. */
  readonly elsewhere: readonly string[];
  /** The result of the launches, or null when this run had no part or could not list the workers. */
  readonly run: RecoveryRun | null;
  /** The open sessions that did not come back, for `comeBackExit`. */
  readonly absent: readonly boolean[];
}

const nothingLaunched = (absent: readonly boolean[] = [], elsewhere: readonly string[] = []): SecondStart => ({
  planned: [], elsewhere, run: null, absent,
});

/** The warning of a start that finds the record in use. `checked` is false when nothing shows if that run still works. */
const busyWarning = (checked: boolean): string =>
  checked
    ? `Another recovery of this ${places.folder} is at work, so this ${commands.start} starts no ${roles.worker}. ` +
      `Run "${commandText(commands.start)}" again when it ends.`
    : `${program} cannot check if an earlier recovery still runs, so this ${commands.start} starts no ${roles.worker}. ` +
      `Run "${commandText(commands.start)}" again. To start one ${roles.worker} now, run "${commandText(commandLines.workerResume)} ID".`;

/** The open sessions of a record, from one read. */
interface OpenNow {
  readonly open: readonly OpenSession[];
  /** Why the panes of the workers can not be read, or null. With a reason, `open` holds no worker. */
  readonly unread: string | null;
}

/**
 * The open sessions of the record by the one rule for an open session (`openSessionsNow`), while the session of the factory runs.
 * A coordinator pane that can not be read gets a warning, but not while the run of the record works.
 */
const openNow = async (
  deps: Deps, home: string, config: FactoryConfig, record: RecoveryRecord, run: RunState,
): Promise<OpenNow> => {
  const node = config.core.node.id;
  const ids = record.rows.flatMap(({ role, id }) => (role === roles.worker ? [id] : []));
  const coordinator = await coordinatorNow(deps, home, node, true);
  if (!coordinator.ok && run !== 'live') deps.warn(openSessionText.coordinatorUnchecked(record.command, coordinator.error.message));
  const workers = await workersNow(deps, home, node, ids);
  const now = {
    coordinator: coordinator.ok ? coordinator.value : null, workers: workers.ok ? workers.value : new Map(), sessionRuns: true,
  };
  return { open: await openSessionsNow(deps, home, record, now, run), unread: workers.ok ? null : workers.error.message };
};

/**
 * True for an open session with a live pane that is not back: it waits at a question or a dialog, or no event confirms it. A
 * session that is back and only needs a look is not one of them.
 */
const isHeld = (session: OpenSession): session is PaneSession => session.kind === 'waits' || session.kind === 'unconfirmed';

/**
 * True for an open session with no live pane that a second start launches. A session that was back and ended before it worked is
 * not one of them.
 */
const isToLaunch = ({ kind }: OpenSession): boolean => kind === 'not-started' || kind === 'not-back' || kind === 'no-id';

const workerIdsOf = (sessions: readonly OpenSession[]): readonly string[] =>
  sessions.flatMap(({ role, id }) => (role === roles.worker ? [id] : []));

/**
 * Name each held session with its pane, and give each one for `comeBackExit`. A folder question of the coordinator gets no line
 * here: the check of the caller names it, with its remedy.
 */
const nameHeld = async (deps: Deps, held: readonly PaneSession[]): Promise<readonly boolean[]> => {
  for (const session of held) {
    if (session.role === roles.coordinator && (await showsTrustQuestion(deps, session.paneId))) continue;
    deps.warn(paneSessionLine(session));
  }
  return held.map(({ kind }) => kind === 'waits');
};

/**
 * Finish the open sessions of the record while the session runs. The one rule for an open session says which they are
 * (`openNow`). It launches each worker that is not started, not back or with no id, and that has no live pane and no stop mark. It
 * never launches the coordinator, nor a worker that was back and ended before it worked. A session with a live pane that is not
 * back (`isHeld`) gets no launch: it is named with its pane and counts as not back. With no worker to launch, or a damaged
 * record, it claims and changes nothing. With no record to trust or to write, with panes of the workers that can not be read, and
 * while another run holds the record, it launches nothing and says so. When the record cannot be written, the panes can not be
 * read, or nothing shows if its run still works, the sessions that it would launch count as not back.
 */
export const finishOpenRows = async (
  deps: Deps, { home, config, answers, noContinue, idle, coordinatorEnded }: RunningStart,
): Promise<SecondStart> => {
  const noLaunch = (reason: string): void =>
    deps.warn(asSentence(`This ${commands.start} starts no ${roles.worker} from the recovery record, because ${reason}`));
  // This check comes before each read of the files that a tracked state folder could hold.
  const untrusted = await stateTrackedReason(deps, home);
  if (untrusted !== null) {
    if (idle.length > 0) noLaunch(untrusted);
    return nothingLaunched();
  }
  const read = await readRecoveryRun(deps, home);
  if (read.state !== 'valid') return nothingLaunched();
  const state = await runStateOf(deps, read.record);
  const { open, unread } = await openNow(deps, home, config, read.record, state);
  // While the run of the record works, it reports its sessions itself.
  const held = state === 'live' ? [] : open.filter(isHeld);
  // Each end that no other run takes over names the held sessions and counts them.
  const ending = async (absent: readonly boolean[] = []): Promise<SecondStart> =>
    nothingLaunched([...absent, ...(await nameHeld(deps, held))]);
  if (idle.length === 0 && !coordinatorEnded) return ending();
  const launchable = open.filter(isToLaunch);
  const coordinator = coordinatorEnded && launchable.some(({ role }) => role === roles.coordinator) ? [false] : [];
  if (unread !== null) {
    if (idle.length > 0) noLaunch(`the panes cannot be read: ${unread}`);
    // No pane shows which of these worked, so the stored result of each row decides what counts.
    const missed = openRecoveryRows(read.record).filter((row) => row.role === roles.worker && idle.includes(row.id));
    return ending([...missed.map(() => false), ...coordinator]);
  }
  if (workerIdsOf(open).length === 0) return ending(coordinator);
  const toStart = workerIdsOf(launchable);
  const ids = idle.filter((id) => toStart.includes(id));
  if (ids.length === 0) {
    if (state === 'ended') return ending(coordinator);
    deps.warn(busyWarning(state === 'live'));
    return ending(state === 'live' ? [] : coordinator);
  }
  // The pointer that a new coordinator replaced stays in its row, so no worker resumes that conversation.
  const former = recoveryRowOf(read.record.rows, { role: roles.coordinator, id: config.core.node.id })?.unused_id;
  const reads: SessionRead[] = [];
  for (const id of ids) {
    const owner = { home, role: roles.worker, id };
    reads.push(await readSessionFacts(deps, former === undefined || former === null ? owner : { ...owner, formerCoordinatorId: former }));
  }
  const claim = await claimRecovery(deps, home, { command: commands.start, sessionRuns: true, noContinue, reads });
  if (!claim.ok) {
    noLaunch(`the record cannot be written: ${claim.error.message}`);
    return ending([...ids.map(() => false), ...coordinator]);
  }
  if (claim.value.kind === 'live') {
    deps.warn(busyWarning(claim.value.checked));
    // A run that works now reports its sessions itself.
    if (claim.value.checked) return nothingLaunched([], toStart);
    // A run that cannot be checked is perhaps gone, so the caller still names its workers, and they count as not back.
    return ending([...ids.map(() => false), ...coordinator]);
  }
  const { run } = claim.value;
  const notBack = await nameHeld(deps, held);
  const own = await withOwnProxies(deps, home, config);
  const workers = await finishing(deps, home, run, () => resumeWorkers(deps, { home, config: own, proxyAnswers: answers, run }));
  return { planned: ids, elsewhere: [], run: workers, absent: [...absentWorkers(workers), ...coordinator, ...notBack] };
};
