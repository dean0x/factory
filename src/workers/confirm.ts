import { asSentence, codedNotReady, failure, notReady, trustQuestionWait, type CliResult } from '../cli/errors.js';
import { readScreenState } from '../comms/typing.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { err, ok, type Result } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { capturePaneArgs } from '../launch/tmux.js';
import { tmuxStep } from '../launch/tmux-run.js';
import {
  capitalize,
  commandLines,
  commandText,
  flags,
  flagText,
  homeTrustWords,
  lastSeen,
  launchConfirm,
  program,
  resetConfirm,
  resetKinds,
  roles,
  trustQuestion,
  type HookEvent,
  type ResetKind,
} from '../names.js';
import { workerPathsOf } from '../state/layout.js';
import { readOwnLastSeen } from './last-seen.js';
import { readCoordinatorPane, readPaneLife, type PaneLife } from './panes.js';

/**
 * The check after the pane of a worker started (design 4.11, "The launch of a worker"). The program of a pane needs time to start,
 * and a `--resume` of a session that can not be loaded ends the program at once, so one read of the pane right after the start
 * proves nothing. The check waits and reads again, at most `launchConfirm.attempts` times. At each check the pane must still be
 * there and still run the launch of the worker. A launch with a session to resume also needs the last-seen line of the worker:
 * the line that the hook of the new session writes, and no older line, confirms that the session loaded. A folder trust question
 * holds back that hook, so a resume that no check confirms reads the screen of the pane once, to name the question in its remedy.
 */

const keys = lastSeen.keys;
const PROMPT_EVENTS: readonly HookEvent[] = [launchConfirm.event, 'UserPromptSubmit', 'PreToolUse', 'Stop', 'Notification'];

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
  /** The folder of the user where the session starts. Absent for a work copy: the remedy of a trust question then names the home. */
  readonly folder?: string;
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

/** What the pane of a new session shows: a folder question, a normal input box, or something else. */
type StartScreen = 'trust-question' | 'prompt' | 'other';

/** Read the pane once. A capture that fails counts as `other`, so the caller keeps its own verdict. */
const readStartScreen = async (deps: Deps, paneId: string): Promise<StartScreen> => {
  const args = capturePaneArgs(paneId);
  if (!args.ok) return 'other';
  const screen = await tmuxStep(deps, args.value);
  if (!screen.ok) return 'other';
  const state = readScreenState(screen.value);
  if (state.kind === 'prompt') return 'prompt';
  return state.kind === 'dialog' && (trustQuestion.question.test(state.text) || trustQuestion.choice.test(state.text)) ? 'trust-question' : 'other';
};

/** True when the pane waits on a question about the folder of the session or an added folder. */
export const showsTrustQuestion = async (deps: Deps, paneId: string): Promise<boolean> =>
  await readStartScreen(deps, paneId) === 'trust-question';

interface CoordinatorTarget {
  readonly home: string;
  readonly config: FactoryConfig;
}

/** The coordinator pane waits on a folder question: a check verdict (exit 3) with the code of `waitsOnTrust`. */
export const coordinatorQuestion = (paneId: string, { home, config }: CoordinatorTarget) => codedNotReady(trustQuestionWait,
  `the ${roles.coordinator} waits on a folder question`,
  `Answer the folder question in pane ${paneId}. Check that the ${roles.coordinator} continues its task. ` +
    homeTrustWords.remedy(home, config.core.session.agent));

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
    if (screen === 'trust-question') {
      const { message, hint = '' } = coordinatorQuestion(pane.value.paneId, target).error;
      return [`${asSentence(capitalize(message))} ${hint}`];
    }
  }
  return [];
};

/**
 * The pane runs, but it waits on a folder trust question, and the session holds back its hook until the answer. This is a check
 * verdict (exit 3) with a code, so that a caller can tell it apart. The owner answers each question in the pane, and
 * `worker watch --ready` then waits for the worker. It never says that the worker resumed.
 */
const waitsOnTrust = (request: LaunchConfirmRequest, reason: string): CliResult<never> => {
  const { folder, home, agent, paneId, workerId } = request;
  return codedNotReady(
    trustQuestionWait,
    `resume not confirmed: the pane ${paneId} of the ${roles.worker} ${workerId} waits on a folder trust question, ` +
      (request.prompt === undefined ? `so its session wrote no ${launchConfirm.event} line within ${SECONDS} seconds (${reason})` : `so ${program} cannot confirm its continue line`),
    `The ${roles.owner} answers each folder trust question in the pane ${paneId}. ` +
      `Then run "${commandText(commandLines.workerWatch)} ${flagText(flags.ready)} ${workerId}". ` +
      `${homeTrustWords.remedy(folder ?? home, agent)} ` +
      `If the ${roles.owner} sees no question in the pane and the earlier conversation did not load, ${recoverySteps(request)}`,
  );
};

/** What a confirm waits for in the last-seen line of the worker. */
interface Expected {
  /** The line must hold one of these events. */
  readonly events: readonly HookEvent[];
  /** The event of the line must be later than this time. */
  readonly after: Date;
  /** The words for that time, for the reason: for example `the start of the pane`. */
  readonly afterWords: string;
  /** When set, the line must belong to another session than this one: the pointer of the worker names a new session. */
  readonly newSessionOf?: string;
  /** When set, the line must belong to this session. */
  readonly sameSessionAs?: string;
}

/**
 * The hook event that confirms what the caller expects, or the reason it does not confirm. The last-seen line must belong to
 * the worker, satisfy any session requirement, hold one of the expected events, and have a time after the given time.
 */
const confirmEvent = async (deps: Deps, home: string, workerId: string, expected: Expected): Promise<Result<HookEvent, string>> => {
  const seen = await readOwnLastSeen(deps, home, workerId);
  if (!seen.ok) return err(`the last-seen line can not be read: ${seen.error.message}`);
  if (seen.value.state === 'unknown') return err(seen.value.reason);
  const { line } = seen.value;
  if (expected.sameSessionAs !== undefined && line[keys.sessionId] !== expected.sameSessionAs) return err('another session');
  const event = line[keys.event];
  if (event === null || !expected.events.includes(event)) {
    return err(`the last event is ${event ?? 'none'}, not ${expected.events.join(' or ')}`);
  }
  const at = Date.parse(line[keys.eventAt] ?? '');
  if (!(at > expected.after.getTime())) return err(`the last ${event} came before ${expected.afterWords}`);
  if (expected.newSessionOf !== undefined && line[keys.sessionId] === expected.newSessionOf) {
    return err(`the pointer of the ${roles.worker} still names the earlier session`);
  }
  return ok(event);
};

/**
 * Waits for the pane to prove itself. Each check comes after a wait of `launchConfirm.intervalMs`. A pane that is gone, that
 * ended, or that does not run the launch is a failure (exit 1). A launch with no session to resume is confirmed by the first check
 * of the pane if it has no prompt. A resume without a prompt needs SessionStart. A launch with a prompt accepts SessionStart
 * or a later launch event. The last-seen line can already hold that later event at the first check. If only SessionStart appears
 * within the bound, the session started but no event confirms the prompt. A screen check distinguishes a folder question from
 * another notification or a missing hook event. The check types nothing and closes no pane.
 */
export const confirmLaunch = async (deps: Deps, request: LaunchConfirmRequest): Promise<CliResult<LaunchConfirmation | undefined>> => {
  const { home, paneId, workerId, launchedAt, resuming, prompt } = request;
  const prompted = prompt !== undefined;
  const checks = resuming || prompted ? launchConfirm.attempts : 1;
  const expected: Expected = {
    events: prompted ? PROMPT_EVENTS : [launchConfirm.event],
    after: launchedAt,
    afterWords: 'the start of the pane',
  };
  let sawSessionStart = false;
  let reason = '';
  for (let check = 1; check <= checks; check += 1) {
    await deps.sleep(launchConfirm.intervalMs);
    const life = await readPaneLife(deps, { home, paneId, workerId });
    if (!life.ok) {
      return failure(life.error.message, `Run "${commandText(commandLines.workerList)}" to see if the ${roles.worker} ${workerId} has a live pane.`);
    }
    if (life.value !== 'running') return paneFailure(request, life.value);
    if (!resuming && !prompted) return ok(undefined);
    const seen = await confirmEvent(deps, home, workerId, expected);
    if (!seen.ok) {
      reason = seen.error;
      continue;
    }
    if (!prompted) return ok(undefined);
    if (seen.value !== launchConfirm.event) {
      if (seen.value === 'Notification' && await showsTrustQuestion(deps, paneId)) return waitsOnTrust(request, 'the prompt waits');
      return ok({ lineConfirmed: true });
    }
    sawSessionStart = true;
  }
  if (await showsTrustQuestion(deps, paneId)) return waitsOnTrust(request, sawSessionStart ? 'the prompt waits' : reason);
  return sawSessionStart ? ok({ lineConfirmed: false }) : notConfirmed(request, reason);
};

/** What the confirm of a typed line needs to know. */
interface TypedLineConfirmRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  /** The pane that took the typed line. */
  readonly paneId: string;
  readonly workerId: string;
  /** The time before the line was typed. A hook event counts only when it is after this time. */
  readonly typedAt: Date;
  /** The id of the session that the pointer of the worker named before the line was typed. */
  readonly sessionBefore: string;
  /** The command that a person runs again, without the program name. */
  readonly again: string;
}

export interface ResetConfirmRequest extends TypedLineConfirmRequest {
  readonly kind: ResetKind;
}

/** The ending of the message for a pane that does not run the launch of the worker any more. */
const RESET_ENDINGS: Readonly<Record<Exclude<PaneLife, 'running'>, string>> = {
  ended: 'ended during the reset',
  gone: 'is gone after the reset line was typed',
  other: `no longer runs the launch of the ${roles.worker}`,
};

/** The pane ended, is gone, or is not the launch of the worker any more: a failure (exit 1). The worker needs a new pane. */
const resetPaneFailure = (request: ResetConfirmRequest, life: Exclude<PaneLife, 'running'>): CliResult<never> =>
  failure(
    `the pane ${request.paneId} of the ${roles.worker} ${request.workerId} ${RESET_ENDINGS[life]}`,
    `Run "${commandFor(commandLines.workerResume, request.workerId)}" to start the ${roles.worker} again.`,
  );

const RESET_SECONDS = (resetConfirm.attempts * resetConfirm.intervalMs) / MS_PER_SECOND;

/** The line was typed, but the hook line of the reset did not come: a check verdict (exit 3), not a fault. It never says that the reset worked. */
const resetNotConfirmed = (request: ResetConfirmRequest, reason: string): CliResult<never> => {
  const { paneId, workerId, kind, again } = request;
  const { events, line } = resetKinds[kind];
  return notReady(
    `the line ${line} was typed into the pane ${paneId} of the ${roles.worker} ${workerId}, but its session wrote no ${events.join(' or ')} line ` +
      `within ${RESET_SECONDS} seconds (${reason}); look at the pane ${paneId}`,
    `Run "${commandFor(commandLines.workerSummon, workerId)}" to look at the pane ${paneId}. Then run "${commandText(again)}" again.`,
  );
};

/**
 * Waits for the session of a worker to show that a reset line took effect. Each check comes after a wait of
 * `resetConfirm.intervalMs`, and there are at most `resetConfirm.attempts` checks. At each check the pane must still run the launch of
 * the worker: a pane that ended, is gone, or is another program is a failure (exit 1). A clear is confirmed by a `SessionStart` line of
 * a new session. A compact is confirmed by a `PreCompact` or `SessionStart` line with a time after the typing, and the session id is not
 * compared. No such line within the checks is "not confirmed" (exit 3). Nothing is typed, closed or undone.
 */
export const confirmReset = async (deps: Deps, request: ResetConfirmRequest): Promise<CliResult<void>> => {
  const { home, paneId, workerId, kind, typedAt, sessionBefore } = request;
  const words = resetKinds[kind];
  let reason = '';
  for (let check = 1; check <= resetConfirm.attempts; check += 1) {
    await deps.sleep(resetConfirm.intervalMs);
    const life = await readPaneLife(deps, { home, paneId, workerId });
    if (!life.ok) {
      return failure(life.error.message, `Run "${commandText(commandLines.workerList)}" to see if the ${roles.worker} ${workerId} has a live pane.`);
    }
    if (life.value !== 'running') return resetPaneFailure(request, life.value);
    const seen = await confirmEvent(deps, home, workerId, {
      events: words.events,
      after: typedAt,
      afterWords: 'the typed line',
      ...(words.newSession ? { newSessionOf: sessionBefore } : {}),
    });
    if (seen.ok) return ok(undefined);
    reason = seen.error;
  }
  return resetNotConfirmed(request, reason);
};

interface RelayConfirmRequest extends TypedLineConfirmRequest {
  readonly id: string;
}

const RELAY_EVENTS: readonly HookEvent[] = ['UserPromptSubmit', 'PreToolUse', 'Stop'];
const RELAY_ENDINGS: Readonly<Record<Exclude<PaneLife, 'running'>, string>> = {
  ended: 'ended after the relay line was typed',
  gone: 'is gone after the relay line was typed',
  other: ENDINGS.other,
};

/** After the keys, check for a later event from the same session. The event does not prove which text started the turn. */
export const confirmRelay = async (deps: Deps, request: RelayConfirmRequest): Promise<CliResult<void>> => {
  const { home, paneId, workerId, id, typedAt, sessionBefore, again } = request;
  const expected: Expected = { events: RELAY_EVENTS, after: typedAt, afterWords: 'the typed line', sameSessionAs: sessionBefore };
  const look = `Run "${commandFor(commandLines.workerSummon, workerId)}" to look at the pane ${paneId}.`;
  let reason = '';
  for (let check = 1; check <= resetConfirm.attempts; check += 1) {
    await deps.sleep(resetConfirm.intervalMs);
    const life = await readPaneLife(deps, { home, paneId, workerId });
    if (!life.ok) return failure(life.error.message, look);
    if (life.value !== 'running') {
      return failure(
        `the pane ${paneId} of the ${roles.worker} ${workerId} ${RELAY_ENDINGS[life.value]}`,
        `Run "${commandFor(commandLines.workerResume, workerId)}" to start the ${roles.worker} again.`,
      );
    }
    const seen = await confirmEvent(deps, home, workerId, expected);
    if (seen.ok) return ok(undefined);
    reason = seen.error;
  }
  return notReady(
    `the line for ${id} was typed, not confirmed: no later event from the same session within ${RESET_SECONDS} seconds (${reason})`,
    `${look} Do this before you run "${commandText(again)}" again. A second run types the line again.`,
  );
};
