import { resolve } from 'node:path';
import { asSentence, failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput } from '../cli/output.js';
import { checkFreeText, typeLine, typeText, type TypingOptions } from '../comms/typing.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { agentSessionList, commands, commandText, env, flags, flagText, roles, schemaIds, typing } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { listLiveSessions, type LiveSession } from '../sessions/live.js';
import { readArrival } from '../sessions/transcript.js';
import { findSession, panesOf } from './session-target.js';

const totalMs = 80_000;
const waitMs = 30_000;
const newSessionMs = 10_000;
const waitAttempts = 30;
const intervalMs = 1_000;
const tmuxMs = 1_000;
const proofReadMs = 1_000;
const proofAttempts = 10;
const reasonWidth = 240;
// The list has two serial stages. The pane and ps reads run in parallel.
const listMs = 2 * agentSessionList.timeoutMs;
// Three pane checks, one submit and one call for each clean-up step (one for clear, two for text).
const clearTypeMs = 5 * tmuxMs + listMs;
const textTypeMs = 6 * tmuxMs + listMs;
const proofMs = proofAttempts * proofReadMs + (proofAttempts - 1) * intervalMs;
const sendMs = textTypeMs + proofMs;
const clearMs = clearTypeMs + newSessionMs + sendMs;
const { states } = agentSessionList;
const fileFlag = flagText(flags.file);
const clearFlag = flagText(flags.clear);
const thenAgain = 'Then try again.';
const timeReason = 'too little time left to send';
const clearTimeReason = 'too little time left to clear and send';
const busy = 'the session is still busy';
const noNewSession = 'no new session after /clear';

type Target = LiveSession & { readonly paneId: string };
type Left = () => number;
type Answer =
  | { readonly status: 'sent' | 'queued'; readonly code: 0; readonly reason?: never }
  | { readonly status: 'unconfirmed' | 'clear-unconfirmed' | 'cleared'; readonly code: 1; readonly reason: string }
  | { readonly status: 'not-sent'; readonly code: 2 | 3; readonly reason: string };

const output = (id: string, pane: string | null, answer: Answer): CommandOutput => {
  const label = displayLine(id) || '-';
  const reason = answer.reason === undefined ? null : displayLine(answer.reason, reasonWidth);
  const lookId = shellWord(id) === id && !id.startsWith('-') ? id : pane;
  const look = commandText(`${commands.look} ${lookId}`);
  const lines = {
    sent: `SENT ${label}`,
    queued: `QUEUED ${label}`,
    'not-sent': `NOT SENT ${label}: ${reason}`,
    unconfirmed: `UNCONFIRMED ${label}: ${asSentence(reason ?? '')} Do not send again. Run "${look}"`,
    'clear-unconfirmed': `CLEAR UNCONFIRMED ${label}, text NOT SENT: ${asSentence(reason ?? '')} Run "${look}" before you send again.`,
    cleared: `CLEARED ${label}, text NOT SENT. Send again without ${clearFlag}`,
  };
  return {
    lines: [{ level: 'text', text: lines[answer.status], alwaysPrint: true }],
    json: { schema: schemaIds.send, status: answer.status, reason, pane }, warnings: [],
    failed: answer.code !== 0, exitCode: answer.code,
  };
};

export const invalidSendFlags = (args: readonly string[]): CommandOutput => {
  const [first = ''] = args;
  return output(first.startsWith('-') ? '' : first, null, {
    status: 'not-sent', code: 2, reason: `invalid flags. Put -- before a text that starts with a dash. Run "${commandText(commands.send)} ${flagText(flags.help)}"`,
  });
};

const withHint = ({ message, hint }: CliError): string => hint === undefined ? message : `${asSentence(message)} ${hint}`;

const filePointer = (path: string): string => `Read ${path} and do what it says.`;
const inputOf = (cwd: string, words: readonly string[], files: readonly string[]) => {
  const [, text] = words;
  if (words.length - 1 + files.length !== 1) return usageError(`give one text or ${fileFlag}`);
  if (text !== undefined) {
    const checked = checkFreeText(text);
    return checked.ok ? ok({ text: checked.value, path: null }) : checked;
  }
  const [file = ''] = files;
  if (file === '') return usageError(`${fileFlag} needs a regular file`);
  const path = resolve(cwd, file);
  const checked = checkFreeText(filePointer(path));
  return checked.ok ? ok({ text: checked.value, path }) : checked;
};

/** Cap a read that has no process time limit. Only reads, never keys, can outlast this timer. */
const readWithin = async <T>(deps: Deps, ms: number, read: () => Promise<CliResult<T>>): Promise<CliResult<T>> => {
  if (ms <= 0) return failure(timeReason);
  const stop = new AbortController();
  try {
    return await Promise.race([read(), deps.sleep(ms, stop.signal).then(() => failure(timeReason))]);
  } finally {
    stop.abort();
  }
};

const ready = (row: LiveSession, idleOnly: boolean): CliResult<void> => {
  if (row.stat === null || !row.stat.includes('+') || row.stat.startsWith('T')) return failure('the session is not in front');
  if (row.state === states.waiting) return failure('the session has a dialog');
  if (row.state === states.unknown) return failure('the session state is unknown');
  if (idleOnly && row.state === states.busy) return failure(busy);
  return ok(undefined);
};

const readSessions = async (deps: Deps): Promise<CliResult<readonly LiveSession[]>> => {
  const list = await listLiveSessions(deps);
  return list.ok ? list : failure('cannot read the session list');
};

const currentInPane = async (deps: Deps, target: Target, readMs?: number): Promise<CliResult<Target | null>> => {
  const list = await (readMs === undefined ? readSessions(deps) : readWithin(deps, readMs, () => readSessions(deps)));
  if (!list.ok) return list;
  // Two sessions can share a shell pane. `ready` then takes only the one in front.
  const match = list.value.find(({ pid, paneId }) => pid === target.pid && paneId === target.paneId);
  return ok(match === undefined ? null : { ...match, paneId: target.paneId });
};

const typingOptions = (deps: Deps, target: Target, clear: boolean, left: Left): TypingOptions => ({
  timeoutMs: tmuxMs,
  rebind: async () => {
    const current = await currentInPane(deps, target);
    if (!current.ok) return current;
    if (current.value === null || current.value.sessionId !== target.sessionId) return failure('the target changed');
    const tailMs = clear ? 2 * tmuxMs + newSessionMs + sendMs : 3 * tmuxMs + proofMs;
    if (left() < tailMs) return failure(clear ? clearTimeReason : timeReason);
    return ready(current.value, clear);
  },
});

const waitForSession = async (deps: Deps, target: Target, clearTyped: boolean, left: Left): Promise<CliResult<Target>> => {
  const until = deps.now().getTime() + (clearTyped ? newSessionMs : waitMs);
  const remaining = () => Math.min(left(), until - deps.now().getTime());
  let lastUnreadable = false;
  for (let attempt = 0; attempt < waitAttempts; attempt += 1) {
    const time = remaining();
    const pause = clearTyped && attempt === 0 ? 0 : intervalMs;
    if (time <= 0 || (!clearTyped && time < pause + listMs)) break;
    if (pause !== 0) await deps.sleep(Math.min(pause, time));
    const readMs = remaining();
    if (readMs <= 0 || (!clearTyped && readMs < listMs)) break;
    const current = await currentInPane(deps, target, clearTyped ? Math.min(readMs, listMs) : undefined);
    lastUnreadable = !current.ok;
    if (!current.ok) continue;
    const row = current.value;
    if (clearTyped) {
      if (remaining() < 0) break;
      if (row !== null && row.sessionId !== target.sessionId) return ok(row);
    } else {
      if (row === null || row.sessionId !== target.sessionId) return failure('the target changed');
      const check = ready(row, false);
      if (!check.ok) return check;
      if (row.state === states.idle) return ok(row);
    }
  }
  if (clearTyped) return failure(noNewSession);
  return failure(lastUnreadable ? 'cannot read the session list' : busy);
};

const prove = async (deps: Deps, target: Target, typedAt: Date, text: string, left: Left): Promise<Answer> => {
  let lastUnreadable = false;
  for (let attempt = 0; attempt < proofAttempts; attempt += 1) {
    if (attempt > 0) {
      if (left() < intervalMs + proofReadMs) break;
      await deps.sleep(intervalMs);
    }
    if (left() < proofReadMs) break;
    const arrival = await readWithin(deps, proofReadMs, () => readArrival(deps, target, typedAt.getTime(), text));
    lastUnreadable = !arrival.ok;
    if (!arrival.ok) continue;
    switch (arrival.value) {
      case 'sent': return { status: 'sent', code: 0 };
      case 'queued': return { status: 'queued', code: 0 };
      case 'other-text': return { status: 'unconfirmed', code: 1, reason: 'an old draft went with the text' };
      case 'no-record': break;
    }
  }
  return { status: 'unconfirmed', code: 1, reason: lastUnreadable ? 'cannot read the arrival record' : 'no arrival record' };
};

const submit = async (deps: Deps, target: Target, text: string, cleared: boolean, left: Left): Promise<Answer> => {
  const notSent = (reason: string, code: 2 | 3 = 3): Answer =>
    cleared ? { status: 'cleared', code: 1, reason } : { status: 'not-sent', code, reason };
  const check = ready(target, false);
  if (!check.ok) return notSent(check.error.message);
  if (left() < sendMs) return notSent(timeReason);
  const typed = await typeText(deps, target.paneId, text, thenAgain, typingOptions(deps, target, false, left));
  switch (typed.kind) {
    case 'bad-input': return notSent(typed.error.message, 2);
    case 'not-typed': return notSent(withHint(typed.error));
    case 'unconfirmed': return { status: 'unconfirmed', code: 1, reason: typed.error.message };
    case 'typed': return prove(deps, target, typed.typedAt, text, left);
  }
};

const clearAndSend = async (deps: Deps, target: Target, text: string, left: Left): Promise<Answer> => {
  if (target.paneId === deps.env[env.tmuxPane]) return { status: 'not-sent', code: 2, reason: 'cannot clear the caller pane' };
  const readyToWait = ready(target, false);
  if (!readyToWait.ok) return { status: 'not-sent', code: 3, reason: readyToWait.error.message };
  const idle = target.state === states.idle ? ok(target) : await waitForSession(deps, target, false, left);
  if (!idle.ok) return { status: 'not-sent', code: 3, reason: idle.error.message };
  if (left() < clearMs) return { status: 'not-sent', code: 3, reason: clearTimeReason };
  const typed = await typeLine(deps, idle.value.paneId, typing.lines.clear, thenAgain, typingOptions(deps, idle.value, true, left));
  switch (typed.kind) {
    case 'bad-input': return { status: 'not-sent', code: 2, reason: typed.error.message };
    case 'not-typed': return { status: 'not-sent', code: 3, reason: withHint(typed.error) };
    case 'unconfirmed': return { status: 'clear-unconfirmed', code: 1, reason: typed.error.message };
    case 'typed': {
      const next = await waitForSession(deps, target, true, left);
      return next.ok ? submit(deps, next.value, text, true, left) : { status: 'clear-unconfirmed', code: 1, reason: next.error.message };
    }
  }
};

export const runSend = async (
  deps: Deps, words: readonly string[], files: readonly string[], clear: boolean, registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [id = ''] = words;
  const refuse = (code: 2 | 3, reason: string) => ok(output(id, null, { status: 'not-sent', code, reason }));
  if (id.trim() === '') return refuse(2, 'give a session ID');
  const input = inputOf(deps.cwd, words, files);
  if (!input.ok) return refuse(2, input.error.message);
  let last = deps.now().getTime();
  const deadline = last + totalMs;
  const left = () => {
    const now = deps.now().getTime();
    // A backwards step must not give the command more time to act.
    last = now >= last ? now : Infinity;
    return deadline - last;
  };
  const { text, path } = input.value;
  if (path !== null) {
    const stat = await readWithin(deps, left(), () => deps.fs.stat(path));
    if (!stat.ok || stat.value !== 'file') return refuse(2, `${fileFlag} needs a regular file`);
  }
  const listed = await readWithin(deps, left(), () => readSessions(deps));
  if (!listed.ok) return refuse(3, listed.error.message);
  const found = await readWithin(deps, left(), () => findSession(deps, listed.value, id, registry, commands.send));
  if (!found.ok) return refuse(found.error.kind === 'usage' ? 2 : 3,
    found.error.kind === 'usage' ? found.error.message : 'cannot resolve the session');
  const { session, workers } = found.value;
  if (workers.length > 0) {
    return refuse(2, `the ID is the name of the session in ${panesOf([session])} and of the ${roles.worker} in ${panesOf(workers)}. Use the pane ID`);
  }
  if (session.paneId === null) return refuse(2, 'the session has no pane');
  const target = { ...session, paneId: session.paneId };
  const answer = await (clear ? clearAndSend(deps, target, text, left) : submit(deps, target, text, false, left));
  return ok(output(id, target.paneId, answer));
};
