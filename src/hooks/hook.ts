import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { loadConfig, readNodeId } from '../config/load.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { ok } from '../core/result.js';
import { describeIssues } from '../core/zod.js';
import { commands, env, hookNames, lastSeen, roles, roleText, type HookEvent, type HookStartSource } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { parseJsonText } from '../state/load.js';
import { countBackground, writeBackground, type BackgroundCounts } from '../workers/background.js';
import { writeCoordinatorSession, writeLastSeen, writeWorkerSession } from '../workers/last-seen.js';
import { readRoleText, roleFaultReason } from '../workers/role-text.js';

/**
 * The hook of Claude Code (design 4.6): Claude Code runs `<program> hook <event>` at the events of the fixed list and passes
 * the event as JSON on stdin. The hook reads only the fields in `hookNames.inputKeys`. It does not open the transcript.
 * It records a `Notification` only for a type that means a dialog waits. It records a known source for `SessionStart`.
 * At a `Stop` it also writes the background counts of the session (`workers/background.ts`), after the last-seen line and the
 * pointer. A fault of that file is a reason on stderr, and it changes nothing else.
 * Every refusal writes nothing. A person never runs it, and it never fails the session that runs it: the caller turns every
 * result into exit 0.
 * One event prints an output: the `SessionStart` of a worker. Its context is the role text of the worker. When the
 * setup text has a fault, the context is the package rules and one line that names the fault. When the config or the input of the hook
 * can not be used, there is no context. Each fault is a reason on stderr. A start, a resume, a clear and a compact all raise that event.
 * The session of the coordinator and every other event of a worker print nothing.
 */

const keys = hookNames.inputKeys;

const inputSchema = z.object({
  [keys.sessionId]: z.string().regex(lastSeen.sessionIdPattern, 'must be a UUID with lower case letters'),
  [keys.eventName]: z.enum(hookNames.events),
  [keys.notificationType]: z.string().optional(),
  [keys.source]: z.enum(hookNames.startSources).optional().catch(undefined),
  // A list that is missing or of another type gives counts that are not known, and the event still counts.
  [keys.backgroundTasks]: z.array(z.unknown()).optional().catch(undefined),
  [keys.sessionCrons]: z.array(z.unknown()).optional().catch(undefined),
});

const isHookEvent = (word: string | undefined): word is HookEvent => hookNames.events.some((event) => event === word);

/** The event that carries a type in its input. */
const typedEvent: HookEvent = 'Notification';

/** The event whose input holds the lists of the background work: the end of a turn. */
const countEvent: HookEvent = 'Stop';

/** The event that gives a worker its role text. */
export const startEvent: HookEvent = 'SessionStart';

/**
 * What a hook gives back. The context is the text that a session gets, or null for a hook that prints nothing. Each problem is
 * a line that the caller prints on stderr. A reason of the role text has no text of a file. The
 * line for a failed write of the last-seen line or of the background counts is the message of that failure, which can name a path.
 */
export interface HookOutcome {
  readonly context: string | null;
  readonly problems: readonly string[];
}

const SILENT: HookOutcome = { context: null, problems: [] };

const NOT_RECORDED = 'the session was not recorded';
const COUNTS_NOT_RECORDED = 'the background counts were not recorded';

const out = hookNames.output;

/** The one JSON object that the hook prints for the context of a session start. */
export const hookOutputOf = (context: string) => ({
  [out.hookSpecificOutput]: { [out.hookEventName]: startEvent, [out.additionalContext]: context },
});

/**
 * What the hook reads from its input: the session id, the type of a notice (absent for an input with no type), and at a `Stop`
 * the background counts (null at every other event).
 */
interface HookInput {
  readonly sessionId: string;
  readonly notificationType: string | undefined;
  readonly startSource: HookStartSource | undefined;
  readonly background: BackgroundCounts | null;
}

/** The fields of the stdin of the hook. The input must name the event that the command line names. */
const readInput = async (deps: Deps, event: HookEvent): Promise<CliResult<HookInput>> => {
  const text = await deps.readStdin(hookNames.maxStdinBytes, hookNames.stdinTimeoutMs);
  if (!text.ok) return text;
  const json = parseJsonText(text.value);
  if (!json.ok) return failure(`the input is not valid: ${json.error}`);
  const parsed = inputSchema.safeParse(json.value);
  if (!parsed.success) return failure(`the input is not valid: ${describeIssues(parsed.error)}`);
  if (parsed.data[keys.eventName] !== event) {
    return failure(`the event of the input is not the event of the command line (${event})`);
  }
  return ok({
    sessionId: parsed.data[keys.sessionId],
    notificationType: parsed.data[keys.notificationType],
    startSource: event === startEvent ? parsed.data[keys.source] : undefined,
    background: event === countEvent ? countBackground(parsed.data[keys.backgroundTasks], parsed.data[keys.sessionCrons]) : null,
  });
};

/**
 * True when the event is a record of the state of the session. A `Notification` counts only for a type of
 * `hookNames.notificationTypes`; a notice of another type, or with no type, says nothing about a dialog.
 */
const recordsState = (event: HookEvent, input: HookInput): boolean =>
  event !== typedEvent || hookNames.notificationTypes.some((type) => type === input.notificationType);

/** True when the environment names a factory folder, so the program started this session. */
export const hasFactoryHome = (deps: Deps): boolean => {
  const folder = deps.env[env.home];
  return folder !== undefined && folder !== '';
};

/** The factory folder of a session, the id that its marker holds, and the id of its worker (null for the session of the node). */
export interface SessionIdentity {
  readonly home: string;
  /** The id of the node, or the id of the worker: the value of the session marker. A last-seen line records it. */
  readonly marker: string;
  readonly worker: string | null;
}

/**
 * The identity of the session that runs a hook. The session marker is the id of the node, or else the id of a worker. The error is
 * the reason that the hook writes nothing.
 */
export const sessionIdentityOf = async (deps: Deps, registry: RecipeRegistry): Promise<CliResult<SessionIdentity>> => {
  // The hook belongs to the session that FACTORY_HOME names, also when the current folder is inside another factory folder.
  const located = await locateHomeFolder(deps, deps.env[env.home], commands.hook);
  if (!located.ok) return located;
  const home = located.value;
  const id = await readNodeId(deps, home, registry);
  if (!id.ok) return failure(`cannot read the id of the ${roles.node}: ${id.error}`);
  const session = deps.env[env.session];
  if (session === id.value) return ok({ home, marker: session, worker: null });
  if (session === undefined || !isSlug(session)) {
    return failure(`${env.session} is not the id of the ${roles.node} or of a ${roles.worker} of ${home}`);
  }
  return ok({ home, marker: session, worker: session });
};

/**
 * Record the event as the last-seen line of the session, then record the session as the newest session of its owner, the
 * worker or the coordinator, so a reader finds the line from the id of the worker or from the id of the node. The line
 * records the id of the session marker, and a session with one marker never rewrites the line of a session with another.
 * The error is the reason that the line, and so the pointer, was not written. The value is the problems: the message of a pointer
 * that failed after the line was written.
 */
const recordSession = async (
  deps: Deps,
  identity: SessionIdentity,
  { sessionId, startSource }: HookInput,
  event: HookEvent,
): Promise<CliResult<readonly string[]>> => {
  const { home, worker, marker } = identity;
  const written = await writeLastSeen(deps, home, sessionId, {
    kind: 'event', event, ...(startSource === undefined ? {} : { startSource }),
  }, marker);
  if (!written.ok) return written;
  const pointer = worker === null
    ? await writeCoordinatorSession(deps, home, sessionId)
    : await writeWorkerSession(deps, home, worker, sessionId);
  return ok(pointer.ok ? [] : [pointer.error.message]);
};

/**
 * The role text of the worker of a node. When the setup text has a fault, the worker gets the package rules, and the fault is a
 * problem. A config that can not be used gives no text. A throw gives no text either, because the hook must still record the session.
 */
const roleOutcomeOf = async (deps: Deps, home: string, registry: RecipeRegistry): Promise<HookOutcome> => {
  try {
    const config = await loadConfig(deps, home, registry);
    if (!config.ok) return { context: null, problems: [roleText.configNotUsable] };
    const read = await readRoleText(deps, { home, config: config.value });
    return read.kind === 'ok'
      ? { context: read.text, problems: [] }
      : { context: read.fallback, problems: [roleFaultReason(read.fault)] };
  } catch {
    return { context: null, problems: [roleText.readFailed] };
  }
};

/**
 * The start of a session of a worker: the role text and the record of the session. The two steps do not depend on each other. A
 * fault of the text does not stop the record, and a failed record does not stop the text: its message is one more problem.
 */
const startOfWorker = async (
  deps: Deps,
  registry: RecipeRegistry,
  identity: SessionIdentity,
  input: HookInput,
): Promise<HookOutcome> => {
  const role = await roleOutcomeOf(deps, identity.home, registry);
  try {
    const recorded = await recordSession(deps, identity, input, startEvent);
    return { ...role, problems: [...role.problems, ...(recorded.ok ? recorded.value : [recorded.error.message])] };
  } catch {
    return { ...role, problems: [...role.problems, NOT_RECORDED] };
  }
};

/**
 * Write the background counts of the session. The last-seen line is written already, so a fault here is one problem and no failure
 * of the hook. A pointer that failed does not stop the counts: older counts of the same session would else read as the counts of
 * this turn. A throw gives a fixed line, because its message could hold a part of the input. The value is the problems.
 */
const countsProblemsOf = async (
  deps: Deps,
  identity: SessionIdentity,
  sessionId: string,
  counts: BackgroundCounts,
): Promise<readonly string[]> => {
  try {
    const written = await writeBackground(deps, identity.home, identity, sessionId, counts);
    return written.ok ? [] : [written.error.message];
  } catch {
    return [COUNTS_NOT_RECORDED];
  }
};

/**
 * Record the event as the last-seen line of the session. The factory folder must have a config, and the session marker names the
 * node or a worker (`sessionIdentityOf`). The hook also records the session as the newest session of its owner after the line is
 * written (see `recordSession`).
 * A `Notification` of a type that does not mean a dialog is a valid input that records nothing: the outcome is silent, and the
 * hook reads no file of the factory. An error is the reason that the hook wrote nothing, and it prints nothing to stdout. An input
 * that the hook can not use is such an error. A pointer or background counts that can not be written are problems in the outcome.
 * The `SessionStart` of a worker is the one event that gives a context: the role text. For that event the failure of the record
 * is a problem in the outcome, and no early return.
 */
export const runHook = async (deps: Deps, args: readonly string[], registry: RecipeRegistry): Promise<CliResult<HookOutcome>> => {
  if (!hasFactoryHome(deps)) return ok(SILENT);

  const [event, ...extra] = args;
  if (!isHookEvent(event) || extra.length > 0) return failure(`the command takes one event of: ${hookNames.events.join(', ')}`);

  const input = await readInput(deps, event);
  if (!input.ok) return input;
  if (!recordsState(event, input.value)) return ok(SILENT);
  const identity = await sessionIdentityOf(deps, registry);
  if (!identity.ok) return identity;
  if (identity.value.worker !== null && event === startEvent) return ok(await startOfWorker(deps, registry, identity.value, input.value));

  const recorded = await recordSession(deps, identity.value, input.value, event);
  if (!recorded.ok) return recorded;
  const { sessionId, background } = input.value;
  const counts = background === null ? [] : await countsProblemsOf(deps, identity.value, sessionId, background);
  return ok({ context: null, problems: [...recorded.value, ...counts] });
};
