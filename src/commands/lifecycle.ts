import { err, ok } from '../core/result.js';
import { asSentence, failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { printable, type CommandOutput, type OutLine } from '../cli/output.js';
import { shownDraft } from '../comms/typing.js';
import { loadConfig } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { MAX_LOST_ITEMS, namedItems } from '../core/root-paths.js';
import { attachHint, type PaneRow } from '../launch/tmux.js';
import { commands, commandText, flags, flagText, homeTrustWords, recoveryText, roles, schemaIds, tmuxNames } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import {
  newProxyAnswers,
  resumeLine,
  resumeWorker,
  type ProxyAnswers,
  type WorkerLaunch,
} from '../workers/launch.js';
import { coordinatorQuestionWarnings } from '../workers/confirm.js';
import { chooseConversation } from '../workers/conversation.js';
import { resumeCommand } from '../workers/folder.js';
import {
  checkTargets,
  endSession,
  rebootFault,
  runsInside,
  stopWorkers,
  stoppedWorkerText,
  warnDrafts,
  workerDrafts,
  type CoordinatorStop,
  type EndReport,
  type StoppedWorker,
} from '../workers/lifecycle.js';
import { listPanes, readPanes } from '../workers/panes.js';
import {
  coordinatorResumeOf, decideAgain, heldByStopMark, recoverWorkers, stoppedText, workersWithoutPane, type ClaimedRun,
  type RecoveryReport,
} from '../workers/recovery.js';
import { listWorkerRecords, requireRecord, type WorkerRecord } from '../workers/registry.js';
import {
  deletedDraftLine,
  draftFields,
  stopCaseText,
  stopDrafts,
  stopStateText,
  stopWorker,
  type PaneDraft,
  type StopOutcome,
} from '../workers/stop.js';
import { readStopMark } from '../workers/stop-mark.js';
import { endListLines, listedJson, readEndList, type EndListRequest } from './end-list.js';
import { prepareLaunch, prepareRoot } from './launch-checks.js';
import { comeBackExit } from './recovery-exit.js';
import { absentWorkers, claimReboot, finishing } from './start-recovery.js';
import { coordinatorEndedLines, coordinatorResumeLine, renderStartFiles, startAgain } from './start.js';

/**
 * The lifecycle verbs (design 4.11): `shutdown` ends this factory, `restart` stops one worker and starts it again with its session
 * id, and `reboot` does that for every worker. Each one reads the list of the panes of its session, makes its checks before the
 * first stop (`checkTargets`) and stops only the panes with the mark of a worker. `shutdown` reads the list again and checks it
 * again after its list of what ends.
 */

export interface LifecycleOptions {
  readonly home: string | undefined;
}

export interface ShutdownOptions extends LifecycleOptions {
  /** Print the list of what ends, and stop nothing. */
  readonly dryRun?: boolean;
  /** Stdout holds the JSON document only, so the list of a real run goes to stderr. */
  readonly json?: boolean;
  /** A real run prints no list. */
  readonly quiet?: boolean;
}

export interface RebootOptions extends LifecycleOptions {
  /** No session that this command starts again gets a line to continue. */
  readonly noContinue?: boolean;
}

export interface RestartOptions extends LifecycleOptions {
  /** The words after the command: the id of the worker. */
  readonly words: readonly string[];
}

const text = (line: string): OutLine => ({ level: 'text', text: line });

const listOf = (ids: readonly string[]): string => ids.join(', ');

const stoppedLines = (stopped: readonly StoppedWorker[]): readonly OutLine[] =>
  stopped.length === 0 ? [] : [text(`Stopped the ${roles.worker}s: ${listOf(stopped.map(stoppedWorkerText))}.`)];

const otherPaneLines = (panes: EndReport['otherPanes']): readonly OutLine[] => {
  if (panes === null) return [text('The list of the other panes of the session could not be read.')];
  const names = panes.map(({ pane, program }) => `${pane} (${program})`);
  return names.length === 0 ? [] : [text(`Panes that end with the session: ${namedItems(names, MAX_LOST_ITEMS)}.`)];
};

const draftLines = (drafts: readonly PaneDraft[]): readonly OutLine[] =>
  drafts.map((draft) => ({ ...text(deletedDraftLine(draft)), alwaysPrint: true }));

/** Each draft that is gone when the session of the node has ended. */
const endDrafts = ({ stopped, coordinatorDraft }: EndReport): readonly PaneDraft[] =>
  [...workerDrafts(stopped), ...(coordinatorDraft === null ? [] : [coordinatorDraft])];

/** A coordinator that waited at its prompt has no line. */
const coordinatorLines = (coordinator: CoordinatorStop | null): readonly OutLine[] => {
  const state = coordinator === null ? '' : stopCaseText(coordinator.state);
  return state === '' ? [] : [text(`Stopped the ${roles.coordinator}${state}.`)];
};

/** The lines about what ends with the session, without the workers. They are true before the end and after it. */
const endLines = ({ coordinator, otherPanes }: EndReport): readonly OutLine[] => [
  ...coordinatorLines(coordinator),
  ...otherPaneLines(otherPanes),
];

const nothingRuns = (session: string): OutLine => text(`Nothing runs: the tmux session ${session} does not run.`);

/** The result of a real shutdown where no session runs. */
const nothingToShutDown = (session: string): CommandOutput => ({
  lines: [nothingRuns(session)],
  json: {
    schema: schemaIds.shutdown, session, running: false, workers: [], workerStates: [], coordinatorState: null, otherPanes: [],
  },
  warnings: [],
  failed: false,
});

/** The report of an end where no session ran. */
const nothingEnded: EndReport = { stopped: [], coordinator: null, otherPanes: [], coordinatorDraft: null };

/** The state of each stopped worker for a JSON document. `ended` is a worker whose program had ended before the command. */
const workerStates = (stopped: readonly StoppedWorker[]) =>
  stopped.map(({ id, outcome }) => ({ id, state: outcome.kind === 'stopped' ? outcome.state ?? 'unknown' : 'ended' }));

/** The state of the coordinator for a JSON document. Null is a coordinator that got no signal. */
const coordinatorState = (coordinator: CoordinatorStop | null) =>
  coordinator === null ? null : coordinator.state ?? 'unknown';

/**
 * Prints the report of a shutdown at once, before the session ends. A command that runs in a pane of the session ends with the
 * session, so the lines that it returns are lost: the lines of the report go to the warning channel (stderr) instead.
 */
const announceEnd = (deps: Deps, session: string, report: EndReport): void => {
  const waiting = report.coordinatorDraft;
  const lines = [
    ...stoppedLines(report.stopped),
    ...draftLines(endDrafts(report).filter((draft) => draft !== waiting || waiting.gone)),
    ...(waiting === null || waiting.gone
      ? []
      : [text(`The draft in the input box of ${waiting.pane} ends with the session: ${shownDraft(waiting.text)}`)]),
    ...endLines(report),
    text(`The tmux session ${session} ends next: this command runs in a pane of it.`),
  ];
  for (const line of lines) deps.warn(line.text);
};

/**
 * The list of what ends, printed at once: it must show before the first stop, and a command in a pane of the session ends before
 * it returns. A write that fails never stops the shutdown.
 */
const showEndList = async (deps: Deps, options: ShutdownOptions, request: EndListRequest): Promise<void> => {
  if (options.quiet === true) return;
  const lines = endListLines(request.session, await readEndList(deps, request)).map((line) => printable(line.text));
  if (options.json === true) {
    for (const line of lines) deps.note(line);
    return;
  }
  await deps.writeStdout(lines.map((line) => `${line}\n`).join(''));
};

/**
 * `shutdown --dry-run`: the list of a real run, and the refusal of a real run when its check before the first stop fails. With
 * no session (`request` is null), it says that nothing runs. It stops nothing, writes no file of the factory and exits 0.
 */
const dryShutdown = async (
  deps: Deps,
  session: string,
  request: EndListRequest | null,
  refused: CliError | null,
): Promise<CommandOutput> => {
  const rows = request === null ? [] : await readEndList(deps, request);
  const refusal = refused === null ? null : `${asSentence(refused.message)} ${refused.hint ?? ''}`.trim();
  return {
    lines: [
      text('Dry run: nothing stops and no file changes.'),
      ...(request === null ? [nothingRuns(session)] : endListLines(session, rows)),
      ...(refusal === null ? [] : [text(`A real run here stops nothing: ${refusal}`)]),
    ],
    json: {
      schema: schemaIds.shutdown, session, running: request !== null, dryRun: true, sessions: listedJson(rows), refusal,
    },
    warnings: [],
    failed: false,
  };
};

/**
 * `shutdown`: ends the tmux session of this factory, with each pane in it, and no other session. With no session it says that nothing runs and exits 0. A session of the same
 * name that belongs to another folder, or that has no home option, stays (exit 3). From the pane of a worker, the command stops
 * nothing (exit 2). Else each worker stops, and the session ends by its exact name. From a pane of the session, the report is
 * printed before the session ends (`announceEnd`). Before the first stop, it prints the list of what ends (`showEndList`), and
 * `--dry-run` prints that list and stops nothing (`dryShutdown`). The list takes time, so a real run then reads the panes again
 * and makes the checks on the new list, which the stop uses. A session that ended in this time is a session that does not run.
 */
export const runShutdown = async (
  deps: Deps,
  options: ShutdownOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const located = await locateHomeFolder(deps, options.home, commands.shutdown);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const session = loaded.value.core.node.id;
  const panes = await readPanes(deps, session, home, commandText(commands.shutdown));
  if (!panes.ok) return panes;
  if (panes.value === null) {
    if (options.dryRun === true) return ok(await dryShutdown(deps, session, null, null));
    return ok(nothingToShutDown(session));
  }
  const checked = await checkTargets(deps, { home, again: commands.shutdown, panes: panes.value, launches: [] });
  const request: EndListRequest = { home, session, panes: panes.value };
  if (options.dryRun === true) return ok(await dryShutdown(deps, session, request, checked.ok ? null : checked.error));
  if (!checked.ok) return checked;
  await showEndList(deps, options, request);
  const now = await readPanes(deps, session, home, commandText(commands.shutdown));
  if (!now.ok) return now;
  if (now.value === null) return ok(nothingToShutDown(session));
  const still = await checkTargets(deps, { home, again: commands.shutdown, panes: now.value, launches: [] });
  if (!still.ok) return still;
  const ended = await endSession(deps, {
    home,
    session,
    panes: now.value,
    command: commands.shutdown,
    ...(runsInside(deps, now.value) ? { beforeEnd: (report: EndReport) => announceEnd(deps, session, report) } : {}),
  });
  if (!ended.ok) return ended;
  const { stopped, otherPanes } = ended.value;
  return ok({
    lines: [
      ...stoppedLines(stopped),
      ...draftLines(endDrafts(ended.value)),
      ...endLines(ended.value),
      text(`Ended the tmux session ${session}.`),
    ],
    json: {
      schema: schemaIds.shutdown, session, running: true, workers: stopped.map(({ id }) => id),
      workerStates: workerStates(stopped), coordinatorState: coordinatorState(ended.value.coordinator), otherPanes,
      ...draftFields(endDrafts(ended.value)),
    },
    warnings: [],
    failed: false,
  });
};

/** The error of a launch after the stop: it says that the worker stopped, and it keeps the remedy of the launch. */
const notStarted = (error: CliError, id: string, stopped: StopOutcome): CliError => {
  const hint = error.hint ?? `Run "${commandText(resumeLine(id))}" to try again.`;
  const message =
    stopped.kind === 'no-pane' ? error.message : `${asSentence(error.message)} The ${roles.worker} ${id} stopped${stopStateText(stopped)} and did not start again`;
  return { ...error, message, hint };
};

const restartOutput = (input: {
  readonly id: string;
  /** The session that the worker continues, or null for a new conversation. */
  readonly resumeId: string | null;
  readonly stopped: StopOutcome;
  readonly launch: WorkerLaunch;
  readonly notes: readonly string[];
}): CommandOutput => {
  const { id, resumeId, stopped, launch, notes } = input;
  const { paneId, proxy, warnings } = launch;
  return {
    lines: [
      ...(stopped.kind === 'no-pane' ? [] : [text(`Stopped the ${roles.worker} ${id}${stopStateText(stopped)}.`)]),
      ...draftLines(stopDrafts(stopped)),
      text(`${resumeId === null ? 'Started' : 'Resumed'} the ${roles.worker} ${id} in the pane ${paneId} of the window ${tmuxNames.windowWorkers}.`),
      text(resumeId === null ? 'It starts a new conversation.' : 'It continues the earlier conversation.'),
    ],
    json: {
      schema: schemaIds.restart, id, stopped: stopped.kind !== 'no-pane', pane: paneId, sessionId: resumeId, proxy,
      ...draftFields(stopDrafts(stopped)),
    },
    warnings: [...notes, ...warnings],
    failed: false,
  };
};

/**
 * `restart ID`: stops one worker and starts it again with its session id. The other workers keep their panes. In order: the checks
 * of `start` for the root and the tools (exit 1) and the session (exit 3: it does not run, or it is the session of another
 * folder); the record of the worker (exit 2); one list of the panes; then the checks before the stop (`checkTargets`): the pane of
 * the caller (exit 2) and the session id of the worker (exit 3). After these checks the worker stops (`stopWorker`) and starts again
 * (`resumeWorker`). A fault of a check stops no worker. The conversation is looked for after the stop, because the session can save
 * it until then. A session that never got a prompt gives a new one (`chooseConversation`).
 */
export const runRestart = async (
  deps: Deps,
  options: RestartOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [id] = options.words;
  if (options.words.length !== 1 || id === undefined) {
    return usageError(
      `${commands.restart} takes one argument: the id of the ${roles.worker}`,
      `Run "${commandText(commands.restart)} ${flagText(flags.help)}".`,
    );
  }
  const located = await locateHomeFolder(deps, options.home, commands.restart);
  if (!located.ok) return located;
  const home = located.value;
  const again = `${commands.restart} ${id}`;
  const prepared = await prepareLaunch(deps, home, registry, commandText(again));
  if (!prepared.ok) return prepared;
  const { config } = prepared.value;
  const record = await requireRecord(deps, home, id, commandText(commands.restart));
  if (!record.ok) return record;
  const session = config.core.node.id;
  const listed = await listPanes(deps, session);
  if (!listed.ok) return listed;
  const panes = listed.value.filter((row) => row.worker === id);
  const checked = await checkTargets(deps, { home, again, panes, launches: [record.value] });
  if (!checked.ok) return checked;
  const line = checked.value.get(id);
  if (line === undefined) {
    return failure(`no session id was checked for the ${roles.worker} ${id}`, `Run "${commandText(again)}" again.`);
  }
  const stopped = await stopWorker(deps, { home, session, workerId: id, panes, again });
  if (!stopped.ok) return stopped;
  const { resumeId, warning } = await chooseConversation(deps, { home, workerId: id, line });
  // The line comes before the launch, so it shows also when the launch fails.
  if (warning !== null) deps.warn(warning);
  const launched = await resumeWorker(deps, {
    home,
    config,
    worker: record.value,
    retry: resumeLine(id),
    ...(resumeId === null ? {} : { resumeId }),
  });
  if (!launched.ok) {
    warnDrafts(deps, stopDrafts(stopped.value));
    return err(notStarted(launched.error, id, stopped.value));
  }
  const newNotes = resumeId === null ? [homeTrustWords.workerNew(launched.value.paneId)] : [];
  return ok(restartOutput({ id, resumeId, stopped: stopped.value, launch: launched.value, notes: newNotes }));
};

/** The lines about the recorded workers: the ones that run, the ones with no usable id, the ones that failed and the ones that stay stopped. */
const recoveryLines = (workers: RecoveryReport | null): readonly OutLine[] =>
  workers === null
    ? []
    : [
        ...(workers.resumed.length === 0 ? [] : [text(`Resumed the ${roles.worker}s: ${listOf(workers.resumed)}.`)]),
        ...(workers.started.length === 0 ? [] : [text(`Started with a new conversation: ${listOf(workers.started)}.`)]),
        ...(workers.skipped.length === 0 ? [] : [text(`Not resumed: ${listOf(workers.skipped)}.`)]),
        ...(workers.failed.length === 0 ? [] : [text(`Did not start again: ${listOf(workers.failed)}.`)]),
        ...(workers.stopped ?? []).map((id) => text(stoppedText(id))),
      ];

/** What a reboot knows after its checks and its claim. */
interface RebootRun {
  readonly home: string;
  readonly session: string;
  readonly config: FactoryConfig;
  /** One set of answers for the run, so each proxy is asked once (the start path and the recovery use it). */
  readonly answers: ProxyAnswers;
  /** The run that holds the record, or null when there is no record. */
  readonly claimed: ClaimedRun | null;
  /** The pointer that a new coordinator replaces: no worker resumes that conversation. */
  readonly former: { readonly formerCoordinatorId?: string };
}

/** The reboot from a pane of the session: the workers stop and start again, and the session with its coordinator pane stays. */
const rebootInside = async (deps: Deps, run: RebootRun, panes: readonly PaneRow[]): Promise<CliResult<CommandOutput>> => {
  const { home, session, config, answers, claimed, former } = run;
  return finishing(deps, home, claimed, async (): Promise<CliResult<CommandOutput>> => {
    const stopped = await stopWorkers(deps, { home, session, panes });
    const drafts = workerDrafts(stopped.stopped);
    const fault = (error: CliError) => {
      warnDrafts(deps, drafts);
      return err(rebootFault(error, stopped.stopped, false));
    };
    if (stopped.fault !== null) return fault(stopped.fault);
    const decided = claimed === null ? ok(null) : await decideAgain(deps, home, claimed, former);
    if (!decided.ok) return fault(decided.error);
    const recovered = await recoverWorkers(deps, { home, config, proxyAnswers: answers, run: decided.value });
    if (!recovered.ok) return fault(recovered.error);
    const { report } = recovered.value;
    const questions = await coordinatorQuestionWarnings(deps, { home, config });
    return ok({
      lines: [
        ...stoppedLines(stopped.stopped),
        ...draftLines(drafts),
        text(`Kept the session ${session} and the ${roles.coordinator} pane.`),
        ...recoveryLines(report),
      ],
      json: {
        schema: schemaIds.reboot, session, inSession: true, stopped: stopped.stopped.map(({ id }) => id), started: false,
        workers: report, workerStates: workerStates(stopped.stopped), coordinatorState: null, otherPanes: [], ...draftFields(drafts),
      },
      warnings: questions,
      ...comeBackExit(absentWorkers(recovered.value)),
    });
  });
};

/** A fault after the session ended. No result holds the lines of the end, so they are printed here. */
const faultAfterEnd = (deps: Deps, ended: EndReport, error: CliError) => {
  for (const line of [...draftLines(endDrafts(ended)), ...endLines(ended)]) deps.warn(line.text);
  return err(rebootFault(error, ended.stopped, true));
};

/**
 * The stops of a reboot from outside, then the second decision of its run (`decideAgain`). With no session, nothing stops and the
 * claim holds.
 */
const endAndDecide = async (
  deps: Deps,
  { home, session, claimed, former }: RebootRun,
  panes: readonly PaneRow[] | null,
): Promise<CliResult<{ readonly ended: EndReport; readonly run: ClaimedRun | null }>> => {
  if (panes === null) return ok({ ended: nothingEnded, run: claimed });
  const ended = await endSession(deps, { home, session, panes, command: commands.reboot });
  if (!ended.ok) return ended;
  if (claimed === null) return ok({ ended: ended.value, run: null });
  const decided = await decideAgain(deps, home, claimed, former);
  return decided.ok ? ok({ ended: ended.value, run: decided.value }) : faultAfterEnd(deps, ended.value, decided.error);
};

/**
 * The workers that a reboot from outside left out, each one with a warning: it has no live pane, no part in the run and no stop
 * mark, so it was made during the reboot. With no record, the start launches each listed worker, so there is none. A list or a
 * read of the panes that fails gets a warning.
 */
const leftOutWorkers = async (deps: Deps, home: string, session: string, run: ClaimedRun | null): Promise<readonly string[]> => {
  if (run === null) return [];
  const missing = await workersWithoutPane(deps, home, session);
  if (!missing.ok) {
    deps.warn(`The ${roles.worker}s are not checked: ${missing.error.message}. ${missing.error.hint ?? ''}`.trimEnd());
    return [];
  }
  const planned = new Set(run.sessions.flatMap(({ read: { facts } }) => (facts.role === roles.worker ? [facts.id] : [])));
  const leftOut: string[] = [];
  for (const id of missing.value) {
    if (planned.has(id) || (await heldByStopMark(deps, home, id))) continue;
    deps.warn(recoveryText.madeDuringReboot(id, resumeCommand(id)));
    leftOut.push(id);
  }
  return leftOut;
};

/**
 * The reboot from outside the session: the session ends as `shutdown` ends it (with no session, nothing ends), and the start path
 * makes it again with the recovery of the coordinator and the workers.
 */
const rebootOutside = async (
  deps: Deps,
  run: RebootRun,
  panes: readonly PaneRow[] | null,
): Promise<CliResult<CommandOutput>> => {
  const { home, session, config, answers, claimed } = run;
  const stops = await endAndDecide(deps, run, panes);
  // `startAgain` marks the run that it gets as done. A fault before it marks the run here.
  if (!stops.ok) return finishing(deps, home, claimed, async () => stops);
  const { ended } = stops.value;
  const started = await startAgain(deps, home, config, answers, stops.value.run);
  if (!started.ok) return faultAfterEnd(deps, ended, started.error);
  const { stopped, otherPanes } = ended;
  const { proxy, coordinatorResumed, coordinatorEnded, workers, absent, warnings } = started.value;
  const leftOut = await leftOutWorkers(deps, home, session, stops.value.run);
  return ok({
    lines: [
      ...stoppedLines(stopped),
      ...draftLines(endDrafts(ended)),
      ...endLines(ended),
      text(`Started the session ${session} again.`),
      ...(coordinatorResumed ? [coordinatorResumeLine()] : []),
      ...recoveryLines(workers),
      ...(coordinatorEnded ? coordinatorEndedLines(session, home) : []),
      text(`Attach with: ${attachHint(session)}`),
    ],
    json: {
      schema: schemaIds.reboot,
      session,
      inSession: false,
      stopped: stopped.map(({ id }) => id),
      workerStates: workerStates(stopped),
      coordinatorState: coordinatorState(ended.coordinator),
      otherPanes,
      ...draftFields(endDrafts(ended)),
      started: true,
      proxy,
      coordinatorResumed,
      workers,
      ...(coordinatorEnded ? { coordinatorEnded: true } : {}),
    },
    warnings,
    ...comeBackExit([...absent, ...leftOut.map(() => false)]),
  });
};

/** The workers that no stop mark holds. The recovery names a damaged mark, so this read gives no warning. */
const withoutStopMark = async (deps: Deps, home: string, records: readonly WorkerRecord[]): Promise<readonly WorkerRecord[]> => {
  const open: WorkerRecord[] = [];
  for (const record of records) {
    if ((await readStopMark(deps, home, record.id)).kind === 'none') open.push(record);
  }
  return open;
};

/**
 * `reboot`: every recorded worker stops and starts again with its session id. A worker that a stop mark holds does not start
 * again, needs no session id and is no failure. In order: the checks of `start` for the root and the
 * tools (exit 1); the session of the node, which must be the session of this folder when it runs (exit 3); one list of the panes;
 * then the checks before the first stop (`checkTargets`): the pane of the caller (exit 2) and a session id for each recorded worker
 * (exit 3), from its line, or from its pointer alone when the line is lost. With no session, nothing stops and the start path
 * recovers the workers as `start` does.
 * Outside the session, the steps of `start` that change a file come first (the managed blocks rendered again, and the hook
 * settings). Then the run claims the record of the recovery, before the first stop (`claimReboot`). Then the session ends as
 * `shutdown` ends it, and it starts again with its recovery. Inside the session (the pane of the caller is a pane of it), only the
 * workers stop and start again, and the coordinator pane stays. After the stops, each session is decided again (`decideAgain`), so
 * a session gets a line for what it did up to its stop. With `--no-continue`, none gets a line. A worker that is made during a
 * reboot from outside does not start: the output names it, and it counts as not back.
 * A fault after the first stop names the workers that stopped, and its remedy finishes the reboot (`rebootFault`). A session that
 * did not come back gives the exit code 1, or 3 when each such session waits at a question or a dialog (`comeBackExit`).
 */
export const runReboot = async (
  deps: Deps,
  options: RebootOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const located = await locateHomeFolder(deps, options.home, commands.reboot);
  if (!located.ok) return located;
  const home = located.value;
  const prepared = await prepareRoot(deps, home, registry);
  if (!prepared.ok) return prepared;
  const { config } = prepared.value;
  const session = config.core.node.id;
  const panes = await readPanes(deps, session, home, commandText(commands.reboot));
  if (!panes.ok) return panes;
  const running = panes.value;
  const listed = running === null ? null : await listWorkerRecords(deps, home);
  if (listed !== null && !listed.ok) return listed;
  const checked = await checkTargets(deps, {
    home,
    again: commands.reboot,
    panes: running ?? [],
    launches: listed === null ? [] : await withoutStopMark(deps, home, listed.value.workers),
    idOnly: true,
  });
  if (!checked.ok) return checked;
  const inside = running !== null && runsInside(deps, running);
  if (inside) {
    for (const note of prepared.value.launchNotes) deps.warn(note);
  } else {
    // Outside the session, the coordinator starts as `start` starts it, so the steps of `start` that change a file come first.
    const rendered = await renderStartFiles(deps, home, config, commands.reboot);
    if (!rendered.ok) return rendered;
  }
  // Only a new coordinator replaces a pointer.
  const unusedId = inside ? undefined : (await coordinatorResumeOf(deps, home)).unusedId;
  const former = unusedId === undefined ? {} : { formerCoordinatorId: unusedId };
  const claimed = await claimReboot(deps, {
    home,
    sessionRuns: running !== null,
    noContinue: options.noContinue === true,
    ...(inside ? {} : { coordinatorId: session }),
    ...former,
    // With a session, the list of the checks is the list of the claim. A second read that fails can then drop no worker.
    ...(listed === null ? {} : { workerIds: listed.value.workers.map(({ id }) => id) }),
  });
  if (!claimed.ok) return claimed;
  const run: RebootRun = { home, session, config, answers: newProxyAnswers(), claimed: claimed.value, former };
  return running !== null && inside ? rebootInside(deps, run, running) : rebootOutside(deps, run, running);
};
