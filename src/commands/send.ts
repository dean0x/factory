import { resolve } from 'node:path';
import { asSentence, failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput } from '../cli/output.js';
import { checkFreeText, typeAtNormalPrompt, typeText } from '../comms/typing.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { agentSessionList, commands, commandText, flags, flagText, roles, schemaIds, typing } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { listLiveSessions, type LiveSession } from '../sessions/live.js';
import { readArrival } from '../sessions/transcript.js';
import { findSession, panesOf } from './session-target.js';

const intervalMs = 1_000;
const tmuxMs = 1_000;
const idleAttempts = 30;
const newSessionAttempts = 10;
const proofAttempts = 10;
const reasonWidth = 240;
const { states } = agentSessionList;
const fileFlag = flagText(flags.file);
const clearFlag = flagText(flags.clear);
const thenAgain = 'Then try again.';
const busy = 'the session is still busy';
const noNewSession = 'no new session after /clear';
const conversationChanged = 'the conversation changed';

type Target = LiveSession & { readonly paneId: string };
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
    cleared: `CLEARED ${label}, text NOT SENT. Run "${look}" before you send again without ${clearFlag}`,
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

/** The keys reach the session only when its process is in front in the pane. */
const requireInFront = ({ stat }: LiveSession): CliResult<void> =>
  stat === null || !stat.includes('+') || stat.startsWith('T') ? failure('the session is not in front') : ok(undefined);

const readSessions = async (deps: Deps): Promise<CliResult<readonly LiveSession[]>> => {
  const list = await listLiveSessions(deps);
  return list.ok ? list : failure('cannot read the session list');
};

const currentInPane = async (deps: Deps, target: Target): Promise<CliResult<Target | null>> => {
  const list = await readSessions(deps);
  if (!list.ok) return list;
  // Two sessions can share a shell pane. `requireInFront` then takes only the one in front.
  const match = list.value.find(({ pid, paneId }) => pid === target.pid && paneId === target.paneId);
  return ok(match === undefined ? null : { ...match, paneId: target.paneId });
};

const clearTargetChanged = (pane: string) => failure(conversationChanged,
  `To send to the open conversation, run "${commandText(`${commands.send} ${shellWord(pane)} TEXT`)}".`);

const requireSameConversation = async (deps: Deps, target: Target, beforeClear: boolean): Promise<CliResult<void>> => {
  const current = await currentInPane(deps, target);
  if (!current.ok) return current;
  if (current.value === null) return failure('the session ended');
  if (current.value.sessionId !== target.sessionId) {
    return beforeClear ? clearTargetChanged(target.paneId) : failure(conversationChanged);
  }
  return requireInFront(current.value);
};

/** Wait until the session does not work: a `/clear` in the queue of a busy session gives no new session in time. */
const waitForIdle = async (deps: Deps, target: Target): Promise<CliResult<Target>> => {
  let row = target;
  let reason = busy;
  for (let attempt = 0; attempt < idleAttempts; attempt += 1) {
    if (attempt > 0) {
      await deps.sleep(intervalMs);
      const current = await currentInPane(deps, target);
      if (!current.ok) {
        reason = current.error.message;
        continue;
      }
      if (current.value === null) return failure('the session ended');
      if (current.value.sessionId !== target.sessionId) return clearTargetChanged(target.paneId);
      row = current.value;
      reason = busy;
    }
    if (row.state !== states.busy) return ok(row);
  }
  return failure(reason);
};

const waitForNewSession = async (deps: Deps, target: Target): Promise<CliResult<Target>> => {
  for (let attempt = 0; attempt < newSessionAttempts; attempt += 1) {
    if (attempt > 0) await deps.sleep(intervalMs);
    const current = await currentInPane(deps, target);
    if (current.ok && current.value !== null && current.value.sessionId !== target.sessionId) return ok(current.value);
  }
  return failure(noNewSession);
};

const prove = async (deps: Deps, target: Target, typedAt: Date, text: string): Promise<Answer> => {
  let lastUnreadable = false;
  for (let attempt = 0; attempt < proofAttempts; attempt += 1) {
    if (attempt > 0) await deps.sleep(intervalMs);
    const arrival = await readArrival(deps, target, typedAt.getTime(), text);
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

const submit = async (deps: Deps, target: Target, text: string, cleared: boolean): Promise<Answer> => {
  const notSent = (reason: string, code: 2 | 3 = 3): Answer =>
    cleared ? { status: 'cleared', code: 1, reason } : { status: 'not-sent', code, reason };
  const front = requireInFront(target);
  if (!front.ok) return notSent(front.error.message);
  const beforeKeys = cleared ? () => requireSameConversation(deps, target, false) : undefined;
  const typed = await typeText(deps, target.paneId, text, thenAgain, tmuxMs, beforeKeys);
  switch (typed.kind) {
    case 'bad-input': return notSent(typed.error.message, 2);
    case 'not-typed': return notSent(withHint(typed.error));
    case 'unconfirmed': return { status: 'unconfirmed', code: 1, reason: typed.error.message };
    case 'typed': return prove(deps, target, typed.typedAt, text);
  }
};

const clearAndSend = async (deps: Deps, target: Target, text: string): Promise<Answer> => {
  const idle = await waitForIdle(deps, target);
  if (!idle.ok) return { status: 'not-sent', code: 3, reason: withHint(idle.error) };
  const front = requireInFront(idle.value);
  if (!front.ok) return { status: 'not-sent', code: 3, reason: front.error.message };
  const typed = await typeAtNormalPrompt(deps, target.paneId, typing.lines.clear, thenAgain, tmuxMs,
    () => requireSameConversation(deps, idle.value, true));
  switch (typed.kind) {
    case 'not-typed': return { status: 'not-sent', code: 3, reason: withHint(typed.error) };
    case 'unconfirmed': return { status: 'clear-unconfirmed', code: 1, reason: typed.error.message };
    case 'typed': {
      const next = await waitForNewSession(deps, idle.value);
      return next.ok ? submit(deps, next.value, text, true) : { status: 'clear-unconfirmed', code: 1, reason: next.error.message };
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
  const { text, path } = input.value;
  if (path !== null) {
    const stat = await deps.fs.stat(path);
    if (!stat.ok || stat.value !== 'file') return refuse(2, `${fileFlag} needs a regular file`);
  }
  const listed = await readSessions(deps);
  if (!listed.ok) return refuse(3, listed.error.message);
  const found = await findSession(deps, listed.value, id, registry, commands.send);
  if (!found.ok) return refuse(found.error.kind === 'usage' ? 2 : 3,
    found.error.kind === 'usage' ? found.error.message : 'cannot resolve the session');
  const { session, workers } = found.value;
  if (workers.length > 0) {
    return refuse(2, `the ID is the name of the session in ${panesOf([session])} and of the ${roles.worker} in ${panesOf(workers)}. Use the pane ID`);
  }
  if (session.paneId === null) return refuse(2, 'the session has no pane');
  const target = { ...session, paneId: session.paneId };
  const answer = await (clear ? clearAndSend(deps, target, text) : submit(deps, target, text, false));
  return ok(output(id, target.paneId, answer));
};
