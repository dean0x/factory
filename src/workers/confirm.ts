import { asSentence, codedNotReady, dialogWait, failure, notReady, trustQuestionWait, type CliResult } from '../cli/errors.js';
import { readScreenState } from '../comms/typing.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { err, ok, type Result } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { capturePaneArgs, type CoordinatorPane } from '../launch/tmux.js';
import { tmuxStep } from '../launch/tmux-run.js';
import {
  capitalize,
  commandLines,
  commandText,
  commands,
  homeTrustWords,
  lastSeen,
  launchConfirm,
  program,
  roles,
  trustQuestion,
  type HookEvent,
} from '../names.js';
import { workerPathsOf } from '../state/layout.js';
import { eventAfter, readOwnCoordinatorSession, readOwnLastSeen } from './last-seen.js';
import { readCoordinatorPane, readPaneLife, type PaneLife } from './panes.js';

/**
 * The check after the pane of a launch started (design 4.11, "The launch of a worker"), for a worker and for the coordinator. The
 * program of a pane needs time to start, and a `--resume` of a session that can not be loaded ends the program at once, so one read
 * of the pane right after the start proves nothing. The check waits and reads again, at most `launchConfirm.attempts` times. At
 * each check the pane must still run the launch. A launch with a session to resume also needs the last-seen line of the session:
 * the line that the hook of the new session writes, and no older line, confirms that the session loaded. A dialog can hold back
 * that hook, so a launch that no check confirms reads the screen of the pane once, to name the folder question or the other dialog.
 * `lookAtLaunch` and `lookAtCoordinator` are one such check with no wait. `watchCoordinator` reads the screen at each check, so it
 * ends at once at a question or a dialog.
 */

const keys = lastSeen.keys;
/** The events that show that a session works on its prompt. */
const WORK_EVENTS: readonly HookEvent[] = ['UserPromptSubmit', 'PreToolUse', 'Stop', 'Notification'];
const PROMPT_EVENTS: readonly HookEvent[] = [launchConfirm.event, ...WORK_EVENTS];

/** What one look at the pane of a launch finds. */
export type LaunchLook =
  | { readonly kind: 'confirmed' | 'folder-question' | 'dialog' }
  /** No event confirms the launch yet. `started` is true when the session started and no event confirms its prompt. */
  | { readonly kind: 'not-yet'; readonly reason: string; readonly started: boolean }
  /** The pane does not run the launch. */
  | { readonly kind: 'ended'; readonly life: Exclude<PaneLife, 'running'> };

/** What one check of the pane and of the last-seen line finds, before a read of the screen. */
type LineCheck =
  | Extract<LaunchLook, { kind: 'ended' }>
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'folder-question' }
  /** `started` is true when the session started and no event confirms its prompt. */
  | { readonly kind: 'not-yet'; readonly reason: string; readonly started: boolean };

/** What the failure of a pane of a launch needs to know. */
export interface PaneFailureRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  /** The id of the pane that the launch made. */
  readonly paneId: string;
  readonly workerId: string;
  /** True for a launch with `--resume`. The pane and the last-seen line must confirm it. */
  readonly resuming: boolean;
}

export interface LaunchConfirmRequest extends PaneFailureRequest {
  readonly agent: string;
  /** True when the launch could not add its hooks. Check the pane only. */
  readonly noHookCheck?: true;
  /** The folder of the user where the session starts. Absent for a work copy. */
  readonly folder?: string;
  /**
   * The clone of the project of a work copy: the remedy of a trust question names it and the home. Absent for a folder of the user,
   * and for a project that the config does not list.
   */
  readonly clone?: string;
  /** The time before the pane was made. A hook event counts only when it is after this time. */
  readonly launchedAt: Date;
  /** The positional prompt, if the launch has one. */
  readonly prompt?: string;
}

export interface LaunchConfirmation {
  /** True when an own event after SessionStart confirms the prompt. */
  readonly lineConfirmed: boolean;
}

/** The command that a person runs for the worker: a command line of `commandLines` and the id. */
const commandFor = (line: string, workerId: string): string => commandText(`${line} ${workerId}`);

/** The ending of the message for a pane that does not run the launch any more. */
const ENDINGS: Readonly<Record<Exclude<PaneLife, 'running'>, string>> = {
  ended: 'ended after the start',
  gone: 'is gone after the start',
  other: `no longer runs the launch of the ${roles.worker}`,
};

const MS_PER_SECOND = 1000;
/** The longest wait, in seconds, for the message of a launch that is not confirmed. */
const SECONDS = (launchConfirm.attempts * launchConfirm.intervalMs) / MS_PER_SECOND;

/** The file that points to the newest session of the worker, as a shell word: a person deletes it to start a new conversation. */
const pointerFile = (home: string, workerId: string): string => shellWord(workerPathsOf(home, workerId).lastSessionFile);

/**
 * The failure of a pane that is gone, ended, or not the launch of the worker. A failed resume names the usual cause, a pointer to a
 * session with no transcript, and the manual step that starts a new conversation. That step is a delete by hand: no command does it.
 * The launch uses it too for a pane that tmux removed before the launch could mark it: a program that ends at once is the same
 * failure at any step.
 */
export const paneFailure = (request: PaneFailureRequest, life: Exclude<PaneLife, 'running'>): CliResult<never> => {
  const { home, paneId, workerId, resuming } = request;
  const message = `the pane ${paneId} of the ${roles.worker} ${workerId} ${ENDINGS[life]}`;
  const again = commandFor(commandLines.workerResume, workerId);
  return resuming
    ? failure(
        `resume failed: ${message}`,
        `A usual cause is a pointer to a session that has no transcript. To start a new conversation, delete the file ${pointerFile(home, workerId)}. ` +
          `Then run "${again}".`,
      )
    : failure(message, `Run "${again}" to try again.`);
};

/** The steps after a person sees that the earlier conversation did not load. */
const recoverySteps = ({ home, workerId }: LaunchConfirmRequest): string =>
  `run "${commandFor(commandLines.workerStop, workerId)}", ` +
  `delete the file ${pointerFile(home, workerId)}, and run "${commandFor(commandLines.workerResume, workerId)}" to start a new conversation.`;

/**
 * The pane runs, but the line of the new session did not come. This is a check verdict (exit 3), not a fault: the command can not
 * tell if the session loaded. It never says that the worker resumed.
 */
const notConfirmed = (request: LaunchConfirmRequest, reason: string): CliResult<never> => {
  const { paneId, workerId } = request;
  return notReady(
    `resume not confirmed: the pane ${paneId} of the ${roles.worker} ${workerId} runs, but its session wrote no ${launchConfirm.event} line ` +
      `within ${SECONDS} seconds (${reason})`,
    `Run "${commandFor(commandLines.workerSummon, workerId)}" to look at the pane ${paneId}. ` +
      `If the earlier conversation did not load, ${recoverySteps(request)}`,
  );
};

/** What the pane of a new session shows: a folder question, another dialog, a normal input box, or something else. */
type StartScreen = 'trust-question' | 'dialog' | 'prompt' | 'other';

/** Read the pane once. A capture that fails counts as `other`, so the caller keeps its own verdict. */
const readStartScreen = async (deps: Deps, paneId: string): Promise<StartScreen> => {
  const screen = await tmuxStep(deps, capturePaneArgs(paneId));
  if (!screen.ok) return 'other';
  const state = readScreenState(screen.value);
  if (state.kind === 'prompt') return 'prompt';
  if (state.kind !== 'dialog') return 'other';
  return trustQuestion.question.test(state.text) || trustQuestion.choice.test(state.text) ? 'trust-question' : 'dialog';
};

/** True when the pane waits on a question about the folder of the session or an added folder. */
export const showsTrustQuestion = async (deps: Deps, paneId: string): Promise<boolean> =>
  await readStartScreen(deps, paneId) === 'trust-question';

/** The look at a launch that no event confirms: the screen of the pane names a question or a dialog, when it shows one. */
const lookAtScreen = async (
  deps: Deps, paneId: string, { reason, started }: { readonly reason: string; readonly started: boolean },
): Promise<LaunchLook> => {
  const screen = await readStartScreen(deps, paneId);
  if (screen === 'trust-question') return { kind: 'folder-question' };
  return screen === 'dialog' ? { kind: 'dialog' } : { kind: 'not-yet', reason, started };
};

/** The look that one check gives. Only a check that does not settle the launch reads the screen. */
const lookAfter = async (deps: Deps, paneId: string, checked: CliResult<LineCheck>): Promise<CliResult<LaunchLook>> => {
  if (!checked.ok) return checked;
  return ok(checked.value.kind === 'not-yet' ? await lookAtScreen(deps, paneId, checked.value) : checked.value);
};

type NotYet = Extract<LaunchLook, { kind: 'not-yet' }>;

/**
 * Checks at most `launchConfirm.attempts` times, each check after a wait of `launchConfirm.intervalMs`, and ends at the first
 * result that is not `not-yet`. A session that started once stays started.
 */
const waitForCheck = async <T extends LaunchLook>(deps: Deps, check: () => Promise<CliResult<T>>): Promise<CliResult<T | NotYet>> => {
  let waiting: NotYet = { kind: 'not-yet', reason: '', started: false };
  for (let attempt = 1; attempt <= launchConfirm.attempts; attempt += 1) {
    await deps.sleep(launchConfirm.intervalMs);
    const checked = await check();
    if (!checked.ok || checked.value.kind !== 'not-yet') return checked;
    if (!waiting.started) waiting = checked.value;
  }
  return ok(waiting);
};

interface CoordinatorTarget {
  readonly home: string;
  readonly config: FactoryConfig;
}

/** The coordinator pane waits on a folder question: a check verdict (exit 3) with the code of `waitsOnTrust`. */
export const coordinatorQuestion = (paneId: string, { home, config }: CoordinatorTarget) => codedNotReady(trustQuestionWait,
  `the ${roles.coordinator} waits on a folder question`,
  `Answer the folder question in pane ${paneId}. Check that the ${roles.coordinator} continues its task. ` +
    homeTrustWords.remedy(home, config.core.session.agent));

/** The coordinator pane waits at a dialog that is not the folder question: a check verdict (exit 3) with the code `dialogWait`. */
export const coordinatorDialog = (paneId: string) => codedNotReady(dialogWait,
  `the ${roles.coordinator} waits at a dialog in the pane ${paneId}`,
  `Answer the dialog in pane ${paneId}. ${capitalize(program)} does not answer it.`);

/** The warning about a coordinator that waits at the folder question, or at another dialog: what it is, and the remedy. */
export const coordinatorWaitWarning = (paneId: string, dialog: boolean, target: CoordinatorTarget): string => {
  const { message, hint = '' } = (dialog ? coordinatorDialog(paneId) : coordinatorQuestion(paneId, target)).error;
  return `${asSentence(capitalize(message))} ${hint}`;
};

/**
 * Looks for a folder question in the coordinator pane after a start, at most `checks` times. It ends at a question, at a normal
 * input box, and at a pane that is gone or ended. The value is one warning for a question, else none. It types nothing.
 */
export const coordinatorQuestionWarnings = async (deps: Deps, target: CoordinatorTarget, checks: number): Promise<readonly string[]> => {
  for (let check = 1; check <= checks; check += 1) {
    if (check > 1) await deps.sleep(launchConfirm.intervalMs);
    const pane = await readCoordinatorPane(deps, target.config.core.node.id);
    if (!pane.ok || pane.value === null || pane.value.dead) return [];
    const screen = await readStartScreen(deps, pane.value.paneId);
    if (screen === 'prompt') return [];
    if (screen === 'trust-question') return [coordinatorWaitWarning(pane.value.paneId, false, target)];
  }
  return [];
};

/** The coordinator launch to check. */
export interface CoordinatorLaunch extends CoordinatorTarget {
  readonly paneId: string;
  /** A time in milliseconds before the program of the launch started. A hook event counts only when it is after this time. */
  readonly launchedAt: number;
  /** The pid of the program that a respawn of the same pane replaces. Only `refresh` gives it: the pane must have a new pid. */
  readonly replacedPid?: number;
  /** A launch with no continue line: its SessionStart confirms it, because no prompt starts a turn. */
  readonly noLine?: true;
}

const coordinatorLife = (pane: CoordinatorPane | null, { paneId, replacedPid }: CoordinatorLaunch): PaneLife => {
  if (pane === null || pane.paneId !== paneId) return 'gone';
  if (pane.dead) return 'ended';
  return pane.pid === replacedPid ? 'other' : 'running';
};

/** One check of the coordinator pane and of its last-seen line. It reads the screen only to name the cause of a notification. */
const checkCoordinator = async (deps: Deps, launch: CoordinatorLaunch): Promise<CliResult<LineCheck>> => {
  const { home, config, paneId, launchedAt, noLine } = launch;
  const pane = await readCoordinatorPane(deps, config.core.node.id);
  if (!pane.ok) return pane;
  const life = coordinatorLife(pane.value, launch);
  if (life !== 'running') return ok({ kind: 'ended', life });
  const seen = await readOwnCoordinatorSession(deps, home);
  if (!seen.ok) return seen;
  const event = seen.value.state === 'valid' && eventAfter(seen.value.line, launchedAt) ? seen.value.line[keys.event] : null;
  if (event === 'Notification' && await showsTrustQuestion(deps, paneId)) return ok({ kind: 'folder-question' });
  if (event !== null && (noLine === true ? PROMPT_EVENTS : WORK_EVENTS).includes(event)) return ok({ kind: 'confirmed' });
  return ok(noLine === true
    ? { kind: 'not-yet', reason: `the session wrote no ${launchConfirm.event} line`, started: false }
    : { kind: 'not-yet', reason: 'no event confirms the continue line', started: event === launchConfirm.event });
};

/** One look at the coordinator pane of a launch, with no wait. It types nothing. */
export const lookAtCoordinator = async (deps: Deps, launch: CoordinatorLaunch): Promise<CliResult<LaunchLook>> =>
  lookAfter(deps, launch.paneId, await checkCoordinator(deps, launch));

/** Waits for the coordinator to prove its launch with a continue line, then looks once at its screen. It types nothing. */
export const confirmCoordinator = async (deps: Deps, launch: CoordinatorLaunch): Promise<CliResult<LaunchLook>> =>
  lookAfter(deps, launch.paneId, await waitForCheck(deps, () => checkCoordinator(deps, launch)));

/**
 * The same wait, with a look at the screen at each check: it ends at once at a question or a dialog. For a command that brings the
 * person to the session next, because only the person answers there. It types nothing.
 */
export const watchCoordinator = async (deps: Deps, launch: CoordinatorLaunch): Promise<CliResult<LaunchLook>> =>
  waitForCheck(deps, () => lookAtCoordinator(deps, launch));

/** The message of a launch whose pane runs and waits for a person. */
const waitsMessage = ({ paneId, workerId, prompt }: LaunchConfirmRequest, where: string, reason: string): string =>
  `resume not confirmed: the pane ${paneId} of the ${roles.worker} ${workerId} waits ${where}, ` +
  (prompt === undefined
    ? `so its session wrote no ${launchConfirm.event} line within ${SECONDS} seconds (${reason})`
    : `so ${program} cannot confirm its continue line`);

/**
 * The pane runs, but it waits on a folder trust question, and the session holds back its hook until the answer. This is a check
 * verdict (exit 3) with a code, so that a caller can tell it apart. The owner answers each question in the pane, and
 * `watch` can then report the state of the session. This remedy does not confirm a resume.
 */
const waitsOnTrust = (request: LaunchConfirmRequest, reason: string): CliResult<never> => {
  const { folder, clone, home, agent, paneId } = request;
  const trustStep = clone === undefined ? homeTrustWords.remedy(folder ?? home, agent) : homeTrustWords.cloneRemedy(clone, home, agent);
  return codedNotReady(
    trustQuestionWait,
    waitsMessage(request, 'on a folder trust question', reason),
    `The ${roles.owner} answers each folder trust question in the pane ${paneId}. ` +
      `Then run "${commandText(commands.watch)} ${paneId}". ` +
      `${trustStep} ` +
      `If the ${roles.owner} sees no question in the pane and the earlier conversation did not load, ${recoverySteps(request)}`,
  );
};

/** The pane runs, but it waits at a dialog that is not the folder question: exit 3 with the code `dialogWait`. */
const waitsAtDialog = (request: LaunchConfirmRequest, reason: string): CliResult<never> => {
  const { paneId, workerId } = request;
  return codedNotReady(
    dialogWait,
    waitsMessage(request, 'at a dialog', reason),
    `Run "${commandFor(commandLines.workerSummon, workerId)}" to look at the pane ${paneId}. ` +
      `The ${roles.owner} answers the dialog there. ${capitalize(program)} does not answer it. ` +
      `If the pane shows no dialog and the earlier conversation did not load, ${recoverySteps(request)}`,
  );
};

/**
 * The failure of a launch that a later look finds waiting or not confirmed: the words that `confirmLaunch` uses for the same
 * finding. `reason` is what the message gives in brackets.
 */
export const unconfirmedLaunch = (
  request: LaunchConfirmRequest, kind: 'folder-question' | 'dialog' | 'not-yet', reason: string,
): CliResult<never> => {
  if (kind === 'folder-question') return waitsOnTrust(request, reason);
  return kind === 'dialog' ? waitsAtDialog(request, reason) : notConfirmed(request, reason);
};

/** What a confirm waits for in the last-seen line of the worker. */
interface Expected {
  /** The line must hold one of these events. */
  readonly events: readonly HookEvent[];
  /** The event of the line must be later than this time. */
  readonly after: Date;
}

/**
 * The hook event that confirms what the caller expects, or the reason it does not confirm. The last-seen line must belong to
 * the worker, hold one of the expected events, and have a time after the given time.
 */
const confirmEvent = async (deps: Deps, home: string, workerId: string, expected: Expected): Promise<Result<HookEvent, string>> => {
  const seen = await readOwnLastSeen(deps, home, workerId);
  if (!seen.ok) return err(`the last-seen line can not be read: ${seen.error.message}`);
  if (seen.value.state === 'unknown') return err(seen.value.reason);
  const { line } = seen.value;
  const event = line[keys.event];
  if (event === null || !expected.events.includes(event)) {
    return err(`the last event is ${event ?? 'none'}, not ${expected.events.join(' or ')}`);
  }
  if (!eventAfter(line, expected.after.getTime())) return err(`the last ${event} came before the start of the pane`);
  return ok(event);
};

/** True when the launch waits for the last-seen line: a resume or a prompt, with the hooks in place. */
const needsLine = ({ noHookCheck, resuming, prompt }: LaunchConfirmRequest): boolean =>
  noHookCheck !== true && (resuming || prompt !== undefined);

/** One check of the pane and of the last-seen line of a worker. It reads the screen only to name the cause of a notification. */
const checkWorker = async (deps: Deps, request: LaunchConfirmRequest): Promise<CliResult<LineCheck>> => {
  const { home, paneId, workerId, launchedAt, prompt } = request;
  const prompted = prompt !== undefined;
  const life = await readPaneLife(deps, { home, paneId, workerId });
  if (!life.ok) {
    return failure(life.error.message, `Run "${commandText(commandLines.workerList)}" to see if the ${roles.worker} ${workerId} has a live pane.`);
  }
  if (life.value !== 'running') return ok({ kind: 'ended', life: life.value });
  if (!needsLine(request)) return ok({ kind: 'confirmed' });
  const seen = await confirmEvent(deps, home, workerId, { events: prompted ? PROMPT_EVENTS : [launchConfirm.event], after: launchedAt });
  if (!seen.ok) return ok({ kind: 'not-yet', reason: seen.error, started: false });
  if (prompted && seen.value === launchConfirm.event) return ok({ kind: 'not-yet', reason: 'the prompt waits', started: true });
  if (prompted && seen.value === 'Notification' && await showsTrustQuestion(deps, paneId)) return ok({ kind: 'folder-question' });
  return ok({ kind: 'confirmed' });
};

/** One look at the pane of the launch of a worker, with no wait. It types nothing. */
export const lookAtLaunch = async (deps: Deps, request: LaunchConfirmRequest): Promise<CliResult<LaunchLook>> =>
  lookAfter(deps, request.paneId, await checkWorker(deps, request));

/**
 * Waits for the pane to prove itself. Each check comes after a wait of `launchConfirm.intervalMs`. A pane that is gone, that
 * ended, or that does not run the launch is a failure (exit 1). A launch with no session to resume is confirmed by the first check
 * of the pane if it has no prompt. A resume without a prompt needs SessionStart. A launch with a prompt accepts SessionStart
 * or a later launch event. The last-seen line can already hold that later event at the first check. If only SessionStart appears
 * within the bound, the session started but no event confirms the prompt. A screen check distinguishes a folder question and
 * another dialog from a missing hook event. The check types nothing and closes no pane.
 */
export const confirmLaunch = async (deps: Deps, request: LaunchConfirmRequest): Promise<CliResult<LaunchConfirmation | undefined>> => {
  const checked = await waitForCheck(deps, () => checkWorker(deps, request));
  if (!checked.ok) return checked;
  const check = checked.value;
  if (check.kind === 'ended') return paneFailure(request, check.life);
  if (check.kind === 'folder-question') return waitsOnTrust(request, 'the prompt waits');
  if (check.kind === 'confirmed') return ok(needsLine(request) && request.prompt !== undefined ? { lineConfirmed: true } : undefined);
  const look = await lookAtScreen(deps, request.paneId, check);
  if (look.kind === 'folder-question') return waitsOnTrust(request, check.reason);
  if (look.kind === 'dialog') return waitsAtDialog(request, check.reason);
  return check.started ? ok({ lineConfirmed: false }) : notConfirmed(request, check.reason);
};
