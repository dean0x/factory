import { resolve } from 'node:path';
import { asSentence, failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, visibleLine, type CommandOutput } from '../cli/output.js';
import { filePointer, saveTaskFile } from '../comms/task-file.js';
import { checkFreeText, queueLine, typeAtNormalPrompt, typeText, type Draft } from '../comms/typing.js';
import { readNodeId } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { agentSessionList, commands, commandText, env, flags, flagText, maxFileBytes, roles, schemaIds, typing } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { listLiveSessions, type LiveSession } from '../sessions/live.js';
import { readArrival, readWatchTurn } from '../sessions/transcript.js';
import { workerPathsOf } from '../state/layout.js';
import { readPanes } from '../workers/panes.js';
import { findSession, panesOf, withoutWarnings } from './session-target.js';

const intervalMs = 1_000;
const tmuxMs = 1_000;
const idleAttempts = 30;
const newSessionAttempts = 10;
const proofAttempts = 10;
const reasonWidth = 240;
const { states } = agentSessionList;
const fileFlag = flagText(flags.file);
const clearFlag = flagText(flags.clear);
const compactFlag = flagText(flags.compact);
const thenAgain = 'Then try again.';
const busy = 'the session is still busy';
const backgroundWork = 'background work still runs in the session';
const notIdle = 'the session is not idle';
const oldDraftWent = 'an old draft went with the text';
const noNewSession = 'no new session after /clear';
const conversationChanged = 'the conversation changed';

type Target = LiveSession & { readonly paneId: string };
type FixedAction = typeof flags.clear | typeof flags.compact;

/** Like look and watch, a busy session with an ended turn has only background work. */
const hasOnlyBackgroundWork = async (deps: Deps, target: Target): Promise<boolean> => {
  if (target.state !== states.busy) return target.state === states.shell;
  const turn = await readWatchTurn(deps, target);
  return turn.ok && turn.value.turnEnded;
};

/** Why the session cannot take the line now, or null. A compact keeps background work, and a clear waits for it. */
const blockerOf = async (deps: Deps, target: Target, action: FixedAction): Promise<string | null> => {
  if (target.state === states.idle) return null;
  if (action === flags.clear && target.state === states.waiting) return `the session waits for an answer in pane ${target.paneId}`;
  if (await hasOnlyBackgroundWork(deps, target)) return action === flags.clear ? backgroundWork : null;
  return action === flags.clear && target.state === states.busy ? busy : notIdle;
};

type TakenStatus = 'sent' | 'queued';
type Answer = { readonly drafts?: readonly Draft[] } & (
  | { readonly status: TakenStatus; readonly code: 0; readonly reason?: never }
  | { readonly status: 'unconfirmed' | 'clear-unconfirmed' | 'compact-unconfirmed' | 'cleared'; readonly code: 1; readonly reason: string }
  | { readonly status: 'not-sent'; readonly code: 2 | 3; readonly reason: string });

/** The answer with the drafts of an earlier key send before its own drafts. */
const withDrafts = (answer: Answer, earlier: readonly (Draft | undefined)[] = []): Answer => {
  const drafts = [...earlier.filter((draft) => draft !== undefined), ...(answer.drafts ?? [])];
  return drafts.length === 0 ? answer : { ...answer, drafts };
};

/** The bound of a draft in the output: the length limit of a typed line. */
const shownDraft = (text: string): string => displayLine(text, typing.maxTextChars);

const draftLine = (pane: string, { text, deleted }: Draft): string =>
  deleted
    ? `Deleted the draft in the input box of ${pane}: ${shownDraft(text)}`
    : `The draft in the input box of ${pane} may be deleted: ${shownDraft(text)}`;

interface Receipt {
  readonly taskFile?: string;
  readonly compact?: TakenStatus;
  readonly compactOnly?: boolean;
}

const output = (id: string, pane: string | null, answer: Answer, receipt: Receipt = {}): CommandOutput => {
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
    'compact-unconfirmed': `COMPACT UNCONFIRMED ${label}: ${asSentence(reason ?? '')} Run "${look}" before you send again.`,
    cleared: `CLEARED ${label}, text NOT SENT. Run "${look}" before you send again without ${clearFlag}`,
  };
  const { compact, compactOnly } = receipt;
  const taskFile = answer.code === 0 ? undefined : receipt.taskFile;
  const line = (text: string) => ({ level: 'text' as const, text, alwaysPrint: true });
  return {
    lines: [
      ...(compact === undefined ? [] : [line(`${lines[compact]}: ${typing.lines.compact} keys sent to the pane.`)]),
      ...(compactOnly === true ? [] : [line(lines[answer.status])]),
      ...(pane === null ? [] : (answer.drafts ?? []).map((draft) => line(draftLine(pane, draft)))),
      ...(taskFile === undefined ? [] : [{ ...line(`Task file: ${visibleLine(taskFile)}`), fullWidth: true }]),
    ],
    json: {
      schema: schemaIds.send, status: answer.status, reason, pane,
      ...(compact === undefined ? {} : { compact }),
      ...(answer.drafts === undefined
        ? {}
        : { drafts: answer.drafts.map(({ text, deleted }) => ({ text: shownDraft(text), deleted })) }),
      ...(taskFile === undefined ? {} : { taskFile }),
    }, warnings: [],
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

type Input = { readonly kind: 'line' | 'task'; readonly text: string };

const inputOf = async (
  deps: Deps, words: readonly string[], files: readonly string[], compact: boolean,
): Promise<CliResult<Input | null>> => {
  const [, argument] = words;
  const count = words.length - 1 + files.length;
  if (count === 0 && compact) return ok(null);
  if (count !== 1) return usageError(`give one text or ${fileFlag}`);
  const [file] = files;
  if (file !== undefined && file !== '-') {
    if (file === '') return usageError(`${fileFlag} needs a regular file`);
    const path = resolve(deps.cwd, file);
    const line = checkFreeText(filePointer(path));
    if (!line.ok) return usageError('the file path cannot be typed on one plain line');
    const stat = await deps.fs.stat(path);
    if (!stat.ok || stat.value !== 'file') return usageError(`${fileFlag} needs a regular file`);
    return ok({ kind: 'line', text: line.value });
  }
  const read = file === '-' ? await deps.readStdin(maxFileBytes) : ok(argument ?? '');
  if (!read.ok) return read;
  const text = read.value;
  if (Buffer.byteLength(text, 'utf8') > maxFileBytes) return usageError(`the text exceeds ${maxFileBytes} bytes`);
  if (text.trim() === '') return usageError('the text to type is empty');
  const line = checkFreeText(text);
  return ok(line.ok ? { kind: 'line', text: line.value } : { kind: 'task', text });
};

/** A worker mark counts only in the tmux session of the local factory. */
const inboxOf = async (deps: Deps, pane: string, registry: RecipeRegistry): Promise<string | null> => {
  const home = await locateHomeFolder(withoutWarnings(deps), undefined, commands.send);
  if (!home.ok) return null;
  const node = await readNodeId(deps, home.value, registry);
  if (!node.ok) return null;
  const panes = await readPanes(deps, node.value, home.value);
  const worker = panes.ok ? panes.value?.find((row) => row.paneId === pane && !row.dead)?.worker : null;
  return worker == null ? null : workerPathsOf(home.value, worker).inboxDir;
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

const requireSameConversation = async (deps: Deps, target: Target, before?: FixedAction): Promise<CliResult<void>> => {
  const current = await currentInPane(deps, target);
  if (!current.ok) return current;
  if (current.value === null) return failure('the session ended');
  if (current.value.sessionId !== target.sessionId) {
    return before === flags.clear ? clearTargetChanged(target.paneId) : failure(conversationChanged);
  }
  const blocker = before === undefined ? null : await blockerOf(deps, current.value, before);
  return blocker === null ? requireInFront(current.value) : failure(blocker);
};

/** Wait for a target that can take a fixed line. */
const waitForIdle = async (deps: Deps, target: Target, action: FixedAction): Promise<CliResult<Target>> => {
  let row = target;
  let reason: string = notIdle;
  for (let attempt = 0; attempt < idleAttempts; attempt += 1) {
    if (attempt > 0) {
      await deps.sleep(intervalMs);
      const current = await currentInPane(deps, target);
      if (!current.ok) {
        reason = current.error.message;
        continue;
      }
      if (current.value === null) return failure('the session ended');
      if (current.value.sessionId !== target.sessionId) {
        return action === flags.clear ? clearTargetChanged(target.paneId) : failure(conversationChanged);
      }
      row = current.value;
    }
    const blocker = await blockerOf(deps, row, action);
    if (blocker === null) return ok(row);
    reason = blocker;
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
      case 'other-text': return { status: 'unconfirmed', code: 1, reason: oldDraftWent };
      case 'no-record': break;
    }
  }
  return { status: 'unconfirmed', code: 1, reason: lastUnreadable ? 'cannot read the arrival record' : 'no arrival record' };
};

const submit = async (deps: Deps, target: Target, text: string, after?: FixedAction): Promise<Answer> => {
  const notSent = (reason: string, code: 2 | 3 = 3): Answer =>
    after === flags.clear ? { status: 'cleared', code: 1, reason } : { status: 'not-sent', code, reason };
  const front = requireInFront(target);
  if (!front.ok) return notSent(front.error.message);
  const typed = await typeText(deps, target.paneId, text, thenAgain, tmuxMs,
    () => requireSameConversation(deps, target));
  switch (typed.kind) {
    case 'bad-input': return notSent(typed.error.message, 2);
    case 'not-typed': return notSent(withHint(typed.error));
    case 'unconfirmed': return withDrafts({ status: 'unconfirmed', code: 1, reason: typed.error.message }, [typed.draft]);
    case 'typed': {
      const proof = await prove(deps, target, typed.typedAt, text);
      // A draft that went with the text is not surely deleted.
      const draft = proof.reason === oldDraftWent && typed.draft !== undefined ? { ...typed.draft, deleted: false } : typed.draft;
      return withDrafts(proof, [draft]);
    }
  }
};

const clearAndSend = async (deps: Deps, target: Target, text: string): Promise<Answer> => {
  const idle = await waitForIdle(deps, target, flags.clear);
  if (!idle.ok) return { status: 'not-sent', code: 3, reason: withHint(idle.error) };
  const front = requireInFront(idle.value);
  if (!front.ok) return { status: 'not-sent', code: 3, reason: front.error.message };
  const typed = await typeAtNormalPrompt(deps, target.paneId, typing.lines.clear, thenAgain, tmuxMs,
    () => requireSameConversation(deps, idle.value, flags.clear));
  switch (typed.kind) {
    case 'not-typed': return { status: 'not-sent', code: 3, reason: withHint(typed.error) };
    case 'unconfirmed': return withDrafts({ status: 'clear-unconfirmed', code: 1, reason: typed.error.message }, [typed.draft]);
    case 'typed': {
      const next = await waitForNewSession(deps, idle.value);
      const answer: Answer = next.ok
        ? await submit(deps, next.value, text, flags.clear)
        : { status: 'clear-unconfirmed', code: 1, reason: next.error.message };
      return withDrafts(answer, [typed.draft]);
    }
  }
};

const sendCompact = async (deps: Deps, target: Target): Promise<Answer> => {
  const own = deps.env[env.tmuxPane] === target.paneId;
  const ready = own ? ok(target) : await waitForIdle(deps, target, flags.compact);
  if (!ready.ok) return { status: 'not-sent', code: 3, reason: withHint(ready.error) };
  const front = requireInFront(ready.value);
  if (!front.ok) return { status: 'not-sent', code: 3, reason: front.error.message };
  const type = own ? queueLine : typeAtNormalPrompt;
  const typed = await type(deps, target.paneId, typing.lines.compact, thenAgain, tmuxMs,
    () => requireSameConversation(deps, ready.value, own ? undefined : flags.compact));
  switch (typed.kind) {
    case 'not-typed': return { status: 'not-sent', code: 3, reason: withHint(typed.error) };
    case 'unconfirmed': return withDrafts({ status: 'compact-unconfirmed', code: 1, reason: typed.error.message }, [typed.draft]);
    case 'typed': return withDrafts({ status: own ? 'queued' : 'sent', code: 0 }, [typed.draft]);
  }
};

const targetOf = async (deps: Deps, id: string, registry: RecipeRegistry): Promise<CliResult<Target>> => {
  const listed = await readSessions(deps);
  if (!listed.ok) return listed;
  const found = await findSession(deps, listed.value, id, registry, commands.send);
  if (!found.ok) return found.error.kind === 'usage' ? found : failure('cannot resolve the session');
  const { session, workers } = found.value;
  if (workers.length > 0) {
    return usageError(`the ID is the name of the session in ${panesOf([session])} and of the ${roles.worker} in ${panesOf(workers)}. Use the pane ID`);
  }
  return session.paneId === null ? usageError('the session has no pane') : ok({ ...session, paneId: session.paneId });
};

export const runSend = async (
  deps: Deps, words: readonly string[], files: readonly string[], clear: boolean, compact: boolean, registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [id = ''] = words;
  const refuse = (code: 2 | 3, reason: string, receipt?: Receipt) => ok(output(id, null, { status: 'not-sent', code, reason }, receipt));
  if (id.trim() === '') return refuse(2, 'give a session ID');
  if (clear && compact) return refuse(2, `use ${compactFlag} or ${clearFlag}, not both`);
  const input = await inputOf(deps, words, files, compact);
  if (!input.ok) return refuse(2, input.error.message);
  const found = await targetOf(deps, id, registry);
  let taskFile: string | undefined;
  let text = input.value?.text;
  if (input.value?.kind === 'task') {
    const inbox = found.ok ? await inboxOf(deps, found.value.paneId, registry) : null;
    const saved = await saveTaskFile(deps, input.value.text, inbox);
    if (!saved.ok) return refuse(3, withHint(saved.error));
    taskFile = saved.value;
    text = filePointer(taskFile);
  }
  const receipt = taskFile === undefined ? {} : { taskFile };
  if (!found.ok) return refuse(found.error.kind === 'usage' ? 2 : 3, found.error.message, receipt);
  const target = found.value;
  if (compact) {
    const taken = await sendCompact(deps, target);
    if (taken.code !== 0) return ok(output(id, target.paneId, taken, receipt));
    if (text === undefined) return ok(output(id, target.paneId, taken, { compact: taken.status, compactOnly: true }));
    const answer = await submit(deps, target, text, flags.compact);
    return ok(output(id, target.paneId, withDrafts(answer, taken.drafts), { ...receipt, compact: taken.status }));
  }
  // A send without compact has one input.
  if (text === undefined) return refuse(2, `give one text or ${fileFlag}`);
  const answer = await (clear ? clearAndSend(deps, target, text) : submit(deps, target, text));
  return ok(output(id, target.paneId, answer, receipt));
};
