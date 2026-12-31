import { asSentence, failure, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import type { TmuxArgs } from '../launch/tmux.js';
import { commands, commandText, places, recoveryText, roles, tmuxNames } from '../names.js';
import { coordinatorWaitWarning, watchCoordinator, type LaunchLook } from '../workers/confirm.js';
import type { ProxyAnswers } from '../workers/launch.js';
import { readCoordinatorPane } from '../workers/panes.js';
import {
  claimRecovery,
  readSessionFacts,
  recoverWorkers,
  recoveryEndLine,
  type ClaimedRun,
  type Ending,
  type RecoveryRequest,
  type RecoveryRun,
  type SessionRead,
} from '../workers/recovery.js';
import {
  finishRecoveryRun,
  recoveryRowOf,
  updateRecoveryRow,
  type RecoveryOwner,
  type RecoveryRow,
} from '../workers/recovery-record.js';
import { listWorkerRecords } from '../workers/registry.js';
import { stateTrackedReason } from './root-content.js';

/**
 * The recovery record in `start`, and in the start path of `reboot` (design 4.11): the claim before a new session, the row of the
 * coordinator around its pane, and the end of the run.
 */

/** Resume the workers. A list of the workers that can not be read is one warning, and the value is null. */
export const resumeWorkers = async (deps: Deps, request: RecoveryRequest): Promise<RecoveryRun | null> => {
  const recovered = await recoverWorkers(deps, request);
  if (recovered.ok) return recovered.value;
  deps.warn(`The ${roles.worker}s are not resumed: ${recovered.error.message}. ${recovered.error.hint ?? ''}`.trimEnd());
  return null;
};

export interface StartClaimRequest {
  readonly home: string;
  /** The id of the node, which is the id of the coordinator. */
  readonly nodeId: string;
  readonly noContinue: boolean;
  /** The id that the pointer of the coordinator holds and that the new conversation replaces: no worker resumes it. */
  readonly formerCoordinatorId?: string;
}

/**
 * Read each session and take the record, for a session that does not run. Null is a run with no record: it sends no line and
 * stores nothing, and one warning says why. The failure is another run that still works: then nothing starts.
 */
export const claimStart = async (
  deps: Deps, { home, nodeId, noContinue, formerCoordinatorId }: StartClaimRequest,
): Promise<CliResult<ClaimedRun | null>> => {
  const noRecord = (reason: string): CliResult<null> => {
    deps.warn(asSentence(`This start sends no line to a session, because ${reason}`));
    return ok(null);
  };
  // This check comes before each read of the files that a tracked state folder could hold.
  const untrusted = await stateTrackedReason(deps, home);
  if (untrusted !== null) return noRecord(untrusted);
  const listed = await listWorkerRecords(deps, home);
  const owners: readonly RecoveryOwner[] = [
    { role: roles.coordinator, id: nodeId },
    // A list that can not be read is named when the workers are resumed.
    ...(listed.ok ? listed.value.workers.map(({ id }) => ({ role: roles.worker, id })) : []),
  ];
  const former = formerCoordinatorId === undefined ? {} : { formerCoordinatorId };
  const reads: SessionRead[] = [];
  for (const owner of owners) reads.push(await readSessionFacts(deps, { home, ...owner, ...former }));
  const claim = await claimRecovery(deps, home, { command: commands.start, sessionRuns: false, noContinue, reads });
  if (!claim.ok) return noRecord(`the recovery record cannot be written: ${claim.error.message}`);
  if (claim.value.kind === 'claimed') return ok(claim.value.run);
  return failure(
    `another ${commands.start} or ${commands.reboot} of this ${places.folder} is at work, so nothing starts`,
    `Wait until it ends, then run "${commandText(commands.start)}" again.`,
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

export interface ClaimedStart {
  readonly home: string;
  readonly config: FactoryConfig;
  readonly answers: ProxyAnswers;
  readonly run: ClaimedRun;
  readonly session: SessionStart;
}

/** What the start of a new session did. */
export interface BroughtUp {
  /** Null when the workers could not be listed. */
  readonly workers: RecoveryRun | null;
  /** How the recovery of the coordinator ended, or null for a run with no record: it takes no look at the pane. */
  readonly coordinator: Ending | null;
  /** True when the pane of the coordinator does not run its program any more. */
  readonly ended: boolean;
}

/** A write of the row of the coordinator: it is written, another run holds the record, or the write failed. */
const saveCoordinator = async (
  deps: Deps,
  { home, run }: ClaimedStart,
  owner: RecoveryOwner,
  change: Parameters<typeof updateRecoveryRow>[4],
  after = '',
): Promise<'written' | 'not-owner' | 'failed'> => {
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
  deps: Deps, start: ClaimedStart, owner: RecoveryOwner, row: RecoveryRow,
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
  deps: Deps, { home, config }: ClaimedStart, { launchedAt, sent }: { readonly launchedAt: Date; readonly sent: boolean },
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
  { look, paneId }: CoordinatorLooked, { home, config }: ClaimedStart, row: RecoveryRow, sent: boolean,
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
 * Make the session with a claimed run: the row of the coordinator, the session, the workers, then the look at the coordinator. The
 * line about the coordinator comes after the lines of the workers. The caller marks the run as done (`finishing`).
 */
export const bringUpClaimed = async (deps: Deps, start: ClaimedStart): Promise<CliResult<BroughtUp>> => {
  const { home, config, answers, run } = start;
  const owner = { role: roles.coordinator, id: config.core.node.id };
  const row = recoveryRowOf(run.record.rows, owner);
  const planned = run.sessions.find(({ read }) => read.facts.role === owner.role);
  if (row === undefined || planned === undefined) return failure(`the recovery record has no row for the ${roles.coordinator}`);
  const launched = await startCoordinator(deps, start, owner, row);
  if (!launched.ok) return launched;
  const workers = await resumeWorkers(deps, { home, config, proxyAnswers: answers, run });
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
