import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { loadConfig } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { notOwnLocalFile } from '../core/own-local.js';
import { ok } from '../core/result.js';
import { describeIssues } from '../core/zod.js';
import { hookNames, statuslineKeyPath, statuslinePrefixOf, statuslineTextOf } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { parseJsonText } from '../state/load.js';
import { parsePercent, writeLastSeen } from '../workers/last-seen.js';
import { hasFactoryHome, sessionIdentityOf, type SessionIdentity } from './hook.js';

/**
 * The status line wrapper (design 4.6): Claude Code runs `<program> hook statusline` and passes the status line input as
 * JSON on stdin. The wrapper records the context percent in the last-seen line of the session, then shows the status line:
 * the output of the command in `session.statusline` or the short line `context N%`. The command runs only from the own local file
 * of the user (`notOwnLocalFile`). A checked config supplies the node id and layer at the start of the first line. The wrapper
 * reads only the session id, model id and context window fields from stdin. The schema drops the transcript path without opening
 * the file. The caller turns every result into exit 0.
 */

const keys = hookNames.statuslineKeys;
const sessionKey = hookNames.inputKeys.sessionId;

/** A number, or nothing: a null, an absent key and a value of another type all count as no value. */
const count = z.number().optional().catch(undefined);

const usageSchema = z.object({
  [keys.inputTokens]: count,
  [keys.cacheCreationTokens]: count,
  [keys.cacheReadTokens]: count,
});

const windowSchema = z.object({
  [keys.usedPercentage]: count,
  [keys.currentUsage]: usageSchema.optional().catch(undefined),
});

const modelSchema = z.object({ [keys.modelId]: z.string().optional().catch(undefined) });

const inputSchema = z.object({
  [sessionKey]: z.string().optional().catch(undefined),
  [keys.model]: modelSchema.optional().catch(undefined),
  [keys.contextWindow]: windowSchema.optional().catch(undefined),
});

type StatuslineInput = z.infer<typeof inputSchema>;

/** What the wrapper shows: the text for stdout, and the reason for one line on stderr when a step failed (the first one). */
export interface StatuslineShown {
  readonly text: string;
  readonly note: string | null;
}

const parseInput = (text: string): CliResult<StatuslineInput> => {
  const json = parseJsonText(text);
  if (!json.ok) return failure(`the input is not valid: ${json.error}`);
  const parsed = inputSchema.safeParse(json.value);
  return parsed.success ? ok(parsed.data) : failure(`the input is not valid: ${describeIssues(parsed.error)}`);
};

const STANDARD_WINDOW = 200_000;
const LARGE_WINDOW = 1_000_000;

/**
 * The context percent is the share of the model window, rounded to a whole number. If no counts are available,
 * use the supplied percent. If only some counts are available, report no percent.
 */
const percentOf = (input: StatuslineInput): CliResult<number | null> => {
  const window = input[keys.contextWindow];
  if (window === undefined) return ok(null);
  const usage = window[keys.currentUsage];
  const fresh = usage?.[keys.inputTokens];
  const created = usage?.[keys.cacheCreationTokens];
  const read = usage?.[keys.cacheReadTokens];
  if (fresh === undefined && created === undefined && read === undefined) {
    const given = window[keys.usedPercentage];
    return given === undefined ? ok(null) : parsePercent(Math.round(given));
  }
  if (fresh === undefined || created === undefined || read === undefined) return ok(null);
  const total = fresh + created + read;
  const modelId = input[keys.model]?.[keys.modelId];
  const size = total > STANDARD_WINDOW || modelId?.includes('[1m]') ? LARGE_WINDOW : STANDARD_WINDOW;
  return parsePercent(Math.round((total * 100) / size));
};

/** The identity of the session, or null outside a factory session. The error is the reason that the guards refuse the session. */
const identityOfSession = async (deps: Deps, registry: RecipeRegistry): Promise<CliResult<SessionIdentity | null>> =>
  hasFactoryHome(deps) ? sessionIdentityOf(deps, registry) : ok(null);

const record = async (deps: Deps, session: SessionIdentity, sessionId: string | undefined, percent: number): Promise<CliResult<void>> => {
  if (sessionId === undefined) return failure('the input holds no session id');
  const written = await writeLastSeen(deps, session.home, sessionId, { kind: 'percent', percent }, session.marker);
  return written.ok ? ok(undefined) : written;
};

interface SessionConfig {
  readonly command: string | null;
  readonly id: string;
  readonly layer: number;
}

const sessionConfigOf = async (deps: Deps, home: string, registry: RecipeRegistry): Promise<CliResult<SessionConfig>> => {
  const config = await loadConfig(deps, home, registry);
  if (!config.ok) return config;
  const { node, session } = config.value.core;
  return ok({ command: session.statusline, id: node.id, layer: node.layer });
};

/** The command of the owner, or null when the config names none. The error says why the local file does not count. */
const ownCommandOf = async (deps: Deps, home: string, command: string | null): Promise<CliResult<string | null>> => {
  const reason = command === null ? null : await notOwnLocalFile(deps, home);
  return reason === null ? ok(command) : failure(`the command in ${statuslineKeyPath} is not used. ${reason}`);
};

/**
 * The stdout of the command of the owner. The command gets the input text as it came and the environment of this process.
 * It runs in its own process group, so the time limit stops every process that a pipe or a list of the command starts.
 * The stop signal stops the group in the same way.
 */
const ownerOutputOf = async (deps: Deps, command: string, stdin: string, stop: AbortSignal): Promise<CliResult<string>> => {
  const ran = await deps.run(hookNames.shell, ['-c', command], {
    timeoutMs: hookNames.statuslineTimeoutMs,
    input: stdin,
    inheritEnv: true,
    processGroup: true,
    signal: stop,
  });
  if (!ran.ok) return failure(`the status line command failed: ${ran.error.message}`);
  if (ran.value.exitCode !== 0) return failure(`the status line command exited with code ${ran.value.exitCode}`);
  return ok(ran.value.stdout);
};

/**
 * Show the status line and record the context percent. The percent is written only for a session that passes the guards of
 * the hook: a factory folder in the environment that passes the registration check, a session marker that is the id of the
 * node or a registered worker, and a session id in the input that is a UUID. The config supplies the prefix and the
 * command only if the factory folder and session marker pass their checks. The text after the prefix is the command
 * output or `context N%`. With no known percent and no command output, it is `context ?%`.
 *
 * While it runs, the signals of `hookNames.stopSignals` stop the command group of the owner, so that no command stays
 * behind when Claude Code ends the wrapper. The wrapper then ends as usual, with the fallback line. Its handlers are
 * removed when it ends, also after a throw. A SIGKILL can not be caught, so it leaves the group running.
 */
export const runStatusline = async (deps: Deps, registry: RecipeRegistry): Promise<StatuslineShown> => {
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  for (const name of hookNames.stopSignals) deps.signals.on(name, onSignal);
  try {
    return await showStatusline(deps, registry, stop.signal);
  } finally {
    for (const name of hookNames.stopSignals) deps.signals.off(name, onSignal);
  }
};

const showStatusline = async (deps: Deps, registry: RecipeRegistry, stop: AbortSignal): Promise<StatuslineShown> => {
  const read = await deps.readStdin(hookNames.maxStdinBytes);
  if (!read.ok) return { text: statuslineTextOf(null), note: read.error.message };
  const stdin = read.value;

  const notes: string[] = [];
  const keep = <T>(result: CliResult<T>, otherwise: T): T => {
    if (result.ok) return result.value;
    notes.push(result.error.message);
    return otherwise;
  };

  const input = keep(parseInput(stdin), null);
  const percent = keep(input === null ? ok(null) : percentOf(input), null);
  const session = keep(await identityOfSession(deps, registry), null);

  const recorded: CliResult<void> =
    session === null || percent === null ? ok(undefined) : await record(deps, session, input?.[sessionKey], percent);
  keep(recorded, undefined);

  const config = session === null ? null : keep(await sessionConfigOf(deps, session.home, registry), null);
  const command = config === null || session === null ? null : keep(await ownCommandOf(deps, session.home, config.command), null);
  const output = command === null ? null : keep(await ownerOutputOf(deps, command, stdin, stop), null);
  const text = output ?? statuslineTextOf(percent);

  return { text: config === null ? text : `${statuslinePrefixOf(config.id, config.layer)}  ${text}`, note: notes[0] ?? null };
};
