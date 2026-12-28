import { createHash } from 'node:crypto';
import { failure, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { processStartSecondOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { agentSessionList, commands, env, schemaIds, sessionTranscript } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { listLiveSessions, readQuestionPanes, readWaitTime, type LiveSession } from '../sessions/live.js';
import { readLastAnswer, readWatchTurn, type WatchTurn } from '../sessions/transcript.js';
import {
  hasWatchPane, readWatchMemory, sameWatchMark, saveWatchMemory, watchIdentity, watchKey, watchMemoryPath,
  type WatchAdjustment, type WatchIdentity, type WatchMark, type WatchMarkState, type WatchMemory, type WatchQuestion, type WatchUpdates,
} from '../sessions/watch-memory.js';
import { answerCutText, cleanText, fullAnswer } from './look.js';
import { findSession, sharedSessionWarning } from './session-target.js';

const { states } = agentSessionList;
const intervalMs = 20_000;
const capMs = 86_400_000;
const maxListFailures = 3;
const maxParents = 16;

type ReportState = Exclude<WatchMarkState, 'seen'>;
type Change =
  | { readonly state: 'ended'; readonly session: LiveSession | null; readonly identity: WatchIdentity; readonly path?: string }
  | { readonly state: ReportState; readonly session: LiveSession; readonly identity: WatchIdentity; readonly mark: WatchMark; readonly path: string | null;
      readonly finishedToolIds?: ReadonlySet<string> };
type Marks = ReadonlyMap<string, WatchMark>;
interface Poll {
  readonly header: string;
  readonly result: 'changed' | 'timeout' | 'parent-gone';
  readonly code: 0 | 124 | 3;
}
interface ReportRow {
  readonly name: string | null;
  readonly pane: string | null;
  readonly pid: number;
  readonly state: ReportState | 'ended';
  readonly waitingFor: string | null;
  readonly question: string | null;
  readonly text: string | null;
  readonly cut: boolean;
}

/** A shell between the session and tmux can leave the caller without a pane in the list. */
const callerProcesses = async (deps: Deps, parent: number): Promise<ReadonlySet<number>> => {
  const pids = new Set([deps.pid, parent]);
  let pid = parent;
  for (let step = 0; pid > 1 && step < maxParents; step += 1) {
    const read = await deps.run(toolNames.ps, ['-p', String(pid), '-o', 'ppid='], { timeoutMs: agentSessionList.timeoutMs });
    if (!read.ok || read.value.exitCode !== 0) break;
    const text = read.value.stdout.trim();
    if (!/^[1-9][0-9]{0,9}$/.test(text)) break;
    pid = Number(text);
    if (pids.has(pid)) break;
    pids.add(pid);
  }
  return pids;
};

const listSessions = async (deps: Deps) => {
  const listed = await listLiveSessions(deps);
  if (!listed.ok) return listed;
  const live = listed.value.filter(({ stat }) => stat !== null && !stat.startsWith('Z'));
  const questions = await readQuestionPanes(deps, live);
  return questions.ok ? ok({ ...questions.value, sessions: [...live, ...questions.value.sessions] }) : questions;
};

const pickSessions = async (
  deps: Deps, live: readonly LiveSession[], ids: readonly string[], registry: RecipeRegistry,
): Promise<CliResult<{ readonly keys: ReadonlySet<string>; readonly warnings: readonly string[] }>> => {
  const keys = new Set<string>();
  const warnings = new Set<string>();
  for (const id of new Set(ids)) {
    const found = await findSession(deps, live, id, registry, commands.watch);
    if (!found.ok) return found;
    keys.add(watchKey(found.value.session));
    const warning = sharedSessionWarning(found.value);
    if (warning !== null) warnings.add(warning);
  }
  return ok({ keys, warnings: [...warnings] });
};

const questionOf = ({ waitingFor }: LiveSession, turn: WatchTurn, statusAtMs: number | null): WatchQuestion => {
  const reason = waitingFor?.trim() || null;
  return {
    statusAtMs,
    reasonHash: reason === null ? null : createHash('sha256').update(reason).digest('hex').slice(0, 16),
    toolIds: turn.askToolId === null ? turn.openToolIds : [turn.askToolId],
    askOnly: turn.askToolId !== null,
  };
};

const learnQuestion = (before: WatchQuestion, current: WatchQuestion): WatchQuestion => {
  const next = { ...current, statusAtMs: current.statusAtMs ?? before.statusAtMs };
  if (current.askOnly) return next;
  if (before.askOnly) return { ...next, toolIds: before.toolIds, askOnly: true };
  const toolIds = [...new Set([...before.toolIds, ...current.toolIds])].slice(0, sessionTranscript.maxWatchTools);
  return { ...next, toolIds };
};

const seenMark = (sessionId: string, atMs: number | null = null): WatchMark => ({ state: 'seen', sessionId, atMs, question: null });

const answerTimeOf = (prior: WatchMark | undefined, sessionId: string): number | null =>
  prior?.sessionId === sessionId ? prior.atMs : null;

const newerTime = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.max(a, b);

const markOf = (session: LiveSession, turn: WatchTurn, prior: WatchMark | undefined, statusAtMs: number | null): WatchMark => {
  const { sessionId } = session;
  const seen = seenMark(sessionId, answerTimeOf(prior, sessionId));
  if (session.state === states.waiting) {
    return { ...seen, state: 'waits', atMs: newerTime(seen.atMs, turn.answerAtMs), question: questionOf(session, turn, statusAtMs) };
  }
  if (session.state === states.idle || session.state === states.shell || (session.state === states.busy && turn.turnEnded)) {
    return turn.answerAtMs === null ? { ...seen, state: 'ready' } : { ...seen, state: 'done', atMs: turn.answerAtMs };
  }
  return seen;
};

const isNewQuestion = (current: WatchQuestion, before: WatchQuestion, finished?: ReadonlySet<string>): boolean => {
  const newStatus = current.statusAtMs === null || before.statusAtMs === null
    ? current.reasonHash !== before.reasonHash : current.statusAtMs !== before.statusAtMs;
  return newStatus || (finished !== undefined && before.toolIds.some((id) => finished.has(id)));
};

const isChange = (
  mark: WatchMark, prior: WatchMark | undefined, known: boolean, finished?: ReadonlySet<string>,
): mark is WatchMark & { state: ReportState } => {
  switch (mark.state) {
    case 'seen': return false;
    case 'ready': return !known;
    case 'done': {
      const atMs = answerTimeOf(prior, mark.sessionId);
      return atMs === null || (mark.atMs !== null && mark.atMs > atMs);
    }
    case 'waits': return prior?.state !== 'waits' || prior.sessionId !== mark.sessionId || prior.question === null ||
      (mark.question !== null && isNewQuestion(mark.question, prior.question, finished));
    default: { const impossible: never = mark.state; return impossible; }
  }
};

const labelOf = (name: string | null, pane: string | null, pid: number): string => {
  if (name === null) return pane ?? `PID ${pid}`;
  return pane === null ? name : `${name} (${pane})`;
};

const readReport = async (deps: Deps, change: Change): Promise<ReportRow | null> => {
  const { session, state, identity } = change;
  const read = session === null ? ok(null) : await readLastAnswer(deps, session, change.path);
  const summary = read.ok ? read.value : null;
  // If the answer changed after the poll, do not pair its text with the mark of another answer.
  if ((state === 'done' || state === 'ready') && (summary?.answer?.atMs ?? null) !== change.mark.atMs) return null;
  const name = session?.name == null ? null : cleanText(session.name) || null;
  const waitingFor = state === 'waits' && session.waitingFor !== null ? displayLine(cleanText(session.waitingFor), 100).trim() || null : null;
  const question = state === 'waits' && summary?.question != null ? displayLine(cleanText(summary.question), 100).trim() || null : null;
  return { name, pane: identity.paneId, pid: identity.pid, state, waitingFor, question, ...fullAnswer(cleanText(summary?.answer?.text ?? '')) };
};

const outputOf = (
  poll: Poll, sessions: readonly ReportRow[], warnings: readonly string[], afterOutput: () => Promise<CliResult<void>>,
): CommandOutput => {
  const lines: OutLine[] = [{ level: 'text', text: poll.header, alwaysPrint: true }];
  const lineBreak = /[\n\u2028\u2029]/u;
  for (const { name, pane, pid, state, waitingFor, question, text, cut } of sessions) {
    const textName = name?.split(lineBreak).join(' ').trim() || null;
    const identity = labelOf(textName, pane, pid);
    const label = state === 'ended' && textName === null && pane !== null ? `${identity} (PID ${pid})` : identity;
    const details = [waitingFor, question].filter((part) => part !== null).join(' | ').split(lineBreak).join(' ');
    lines.push({ level: 'text', text: `${label} ${state}${details === '' ? '' : ` ${details}`}`, alwaysPrint: true });
    for (const line of text?.split(lineBreak) ?? []) {
      lines.push({ level: 'text', text: `  ${line}`, alwaysPrint: true });
    }
    if (cut) lines.push({ level: 'text', text: answerCutText, alwaysPrint: true });
  }
  const json = { schema: schemaIds.watch, result: poll.result, sessions, ...(warnings.length === 0 ? {} : { warnings }) };
  return { lines, json, warnings, failed: poll.code !== 0, exitCode: poll.code, afterOutput };
};

const stillNew = (change: Change, before: WatchMark | undefined, latest: WatchMark | undefined, known: boolean): boolean => {
  if (change.state === 'ended') return before === undefined || sameWatchMark(before, latest);
  if (change.state === 'waits' || (change.state === 'done' && change.mark.atMs === null)) {
    if (!sameWatchMark(before, latest)) return false;
    if (change.state === 'done') return true;
  }
  return isChange(change.mark, latest, known, change.finishedToolIds);
};

const answerHistory = (memory: WatchMemory, live: readonly LiveSession[], isGone: (pid: number) => boolean) => {
  const pids = new Set(live.map(({ pid }) => pid));
  const ids = new Set<string>();
  const shared = new Set<string>();
  for (const session of live) {
    const { sessionId } = session;
    if (ids.has(sessionId) || memory.marks.get(watchKey(session))?.sessionId === sessionId) shared.add(sessionId);
    ids.add(sessionId);
  }
  const retired = new Map(memory.retired);
  for (const [key, mark] of memory.marks) {
    const identity = watchIdentity(key);
    if (identity === null || pids.has(identity.pid) || mark.sessionId === '' || mark.atMs === null || !isGone(identity.pid)) continue;
    retired.set(mark.sessionId, Math.max(retired.get(mark.sessionId) ?? mark.atMs, mark.atMs));
  }
  return { shared, retired };
};

export const runWatch = async (deps: Deps, ids: readonly string[], registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const parent = deps.parentPid();
  const pane = deps.env[env.tmuxPane] ?? '';
  const defaultPath = watchMemoryPath(deps, pane, parent);
  if (defaultPath === null) return failure('cannot find the user state folder');
  let path = defaultPath;
  const start = deps.now().getTime();
  const deadline = start + capMs;
  const pids = await callerProcesses(deps, parent);
  let memory: WatchMemory = { marks: new Map(), retired: new Map() };
  let seed: Map<string, WatchMark> | null = null;
  let seedSaved = false;
  const known = new Set<string>();
  const observed = new Map<string, WatchMark>();
  const adjusted = new Map<string, WatchAdjustment>();
  const isOther = (session: WatchIdentity): boolean => (pane === '' || session.paneId !== pane) && !pids.has(session.pid);
  const turns = new Map<string, WatchTurn>();
  let selected: ReadonlySet<string> | null = null;
  let warnings: readonly string[] = [];
  let previous = new Map<string, LiveSession>();
  let priorDeferred = new Set<string>();
  let first = true;
  let failed = 0;

  const finish = (
    poll: Poll, sessions: readonly ReportRow[] = [], reports: Marks = new Map(), gone: Marks = new Map(),
    retire: ReadonlySet<string> = new Set(),
  ): CliResult<CommandOutput> => {
    const updates: WatchUpdates = {
      seed: first || seedSaved ? null : seed, seen: observed, adjusted, reports, before: memory.marks, gone, retire,
    };
    return ok(outputOf(poll, sessions, warnings, () => saveWatchMemory(deps, path, updates)));
  };
  const parentGone: Poll = { result: 'parent-gone', header: 'PARENT-GONE: the parent process ended', code: 3 };
  const refreshMarks = async (): Promise<void> => {
    memory = await readWatchMemory(deps, path) ?? memory;
    for (const key of memory.marks.keys()) known.add(key);
  };
  let checkedAt = start;
  for (let check = 0; check <= capMs / intervalMs && checkedAt < deadline; check += 1) {
    if (check > 0) {
      const wait = Math.min(checkedAt + intervalMs, deadline) - deps.now().getTime();
      if (wait > 0) await deps.sleep(wait);
    }
    if (deps.parentPid() !== parent) return finish(parentGone);
    checkedAt = deps.now().getTime();
    if (checkedAt > deadline) break;
    const listed = await listSessions(deps);
    if (!listed.ok) {
      failed += 1;
      if (failed >= maxListFailures) return failure('cannot read the session list');
      continue;
    }
    failed = 0;
    const { sessions, panes } = listed.value;
    const live = sessions.filter(isOther);
    if (first) {
      if (!hasWatchPane(pane)) {
        const livePids = new Set(sessions.filter(({ stat }) => stat !== null).map(({ pid }) => pid));
        const caller = [...pids].find((pid) => pid !== deps.pid && livePids.has(pid)) ?? parent;
        const started = await processStartSecondOf(deps, caller);
        path = watchMemoryPath(deps, pane, caller, started.ok ? started.value : undefined) ?? defaultPath;
      }
      const saved = await readWatchMemory(deps, path);
      if (saved !== null) {
        memory = saved;
        for (const key of saved.marks.keys()) known.add(key);
      } else if (ids.length === 0) {
        seed = new Map();
      }
      if (ids.length > 0) {
        const found = await pickSessions(deps, live, ids, registry);
        if (!found.ok) return found;
        ({ keys: selected, warnings } = found.value);
      }
    }
    const current = new Map(live.map((session) => [watchKey(session), session] as const).filter(([key]) => selected === null || selected.has(key)));
    const priorFor = (snapshot: WatchMemory, history: ReturnType<typeof answerHistory>, key: string, sessionId: string): WatchMark | undefined => {
      const mark = snapshot.marks.get(key);
      const change = adjusted.get(key);
      if (mark !== undefined) return change !== undefined && sameWatchMark(change.before, mark) ? change.after : mark;
      const prior = seed?.get(key) ?? observed.get(key);
      if (prior !== undefined && prior.sessionId === sessionId) return prior;
      const atMs = sessionId === '' || history.shared.has(sessionId) ? undefined : history.retired.get(sessionId);
      return atMs === undefined ? undefined : seenMark(sessionId, atMs);
    };
    const gonePids = new Map<number, boolean>();
    const isGone = (pid: number): boolean => {
      const cached = gonePids.get(pid);
      if (cached !== undefined) return cached;
      const running = deps.isRunning(pid);
      const gone = running.ok && !running.value;
      gonePids.set(pid, gone);
      return gone;
    };
    let history = answerHistory(memory, sessions, isGone);
    const changes = new Map<string, Change>();
    const nextPrevious = new Map(current);
    const deferred = new Set<string>();
    // A folder question uses the pane PID. After the answer, allow one list read for the session to appear.
    const deferEnd = (key: string, { paneId, pid }: WatchIdentity): boolean => {
      if (paneId === null || panes.get(paneId)?.pid !== pid || priorDeferred.has(key)) return false;
      deferred.add(key);
      return true;
    };
    for (const [key, session] of previous) {
      if (current.has(key)) continue;
      if (deferEnd(key, session)) {
        nextPrevious.set(key, session);
        continue;
      }
      const path = turns.get(key)?.path;
      changes.set(key, { session, identity: session, state: 'ended', ...(path == null ? {} : { path }) });
      turns.delete(key);
      seed?.delete(key);
      observed.delete(key);
      adjusted.delete(key);
    }
    if (selected === null) {
      for (const key of memory.marks.keys()) {
        if (current.has(key) || previous.has(key)) continue;
        const identity = watchIdentity(key);
        if (identity !== null && isOther(identity) && !deferEnd(key, identity)) {
          changes.set(key, { session: null, identity, state: 'ended' });
        }
      }
    }
    for (const [key, session] of current) {
      const last = previous.get(key);
      const sameFile = last?.sessionId === session.sessionId && last.cwd === session.cwd;
      if (!sameFile) turns.delete(key);
      const saved = memory.marks.get(key);
      if (saved?.state === 'waits' && session.state !== states.waiting) {
        adjusted.set(key, { before: saved, after: seenMark(saved.sessionId, saved.atMs) });
      }
      const prior = priorFor(memory, history, key, session.sessionId);
      const wasKnown = known.has(key);
      if (!wasKnown) observed.set(key, seenMark(session.sessionId, answerTimeOf(prior, session.sessionId)));
      known.add(key);
      const turn = await readWatchTurn(deps, session, turns.get(key));
      if (!turn.ok) continue;
      turns.set(key, turn.value);
      const { path, size, finishedToolIds } = turn.value;
      const statusAtMs = session.state === states.waiting ? await readWaitTime(deps, session) : null;
      const mark = markOf(session, turn.value, prior, statusAtMs);
      if (first && seed !== null && mark.state !== 'waits') {
        seed.set(key, mark);
      } else if (mark.state === 'ready' && size === null && sameFile && last.state === states.busy && session.state === states.idle) {
        changes.set(key, { session, identity: session, state: 'done', mark: { ...mark, state: 'done', atMs: null }, path });
      } else if (isChange(mark, prior, wasKnown, finishedToolIds)) {
        changes.set(key, { session, identity: session, state: mark.state, mark, path, finishedToolIds });
      } else if (mark.question !== null && prior?.question != null && saved !== undefined) {
        const after = { ...prior, question: learnQuestion(prior.question, mark.question) };
        if (!sameWatchMark(after, prior)) adjusted.set(key, { before: saved, after });
      }
    }
    if (first && seed !== null) {
      // These rows need no report. Keep them if this watch stops before its next poll.
      const saved = await saveWatchMemory(deps, path, {
        seed, seen: new Map(), adjusted: new Map(), reports: new Map(), before: memory.marks, gone: new Map(), retire: new Set(),
      });
      seedSaved = saved.ok;
      if (seedSaved) await refreshMarks();
    }
    first = false;
    previous = nextPrevious;
    priorDeferred = deferred;
    if (deps.parentPid() !== parent) return finish(parentGone);
    if (changes.size === 0) continue;

    const earlier = memory;
    const earlierHistory = history;
    const checkNew = (key: string, change: Change): boolean => {
      const before = earlier.marks.get(key);
      const latest = memory.marks.get(key);
      if (change.state === 'ended') return stillNew(change, before, latest, false);
      if (before !== undefined && latest === undefined) return false;
      const { sessionId } = change.session;
      return stillNew(change, priorFor(earlier, earlierHistory, key, sessionId), priorFor(memory, history, key, sessionId), latest !== undefined);
    };
    await refreshMarks();
    history = answerHistory(memory, sessions, isGone);
    const candidates = [];
    for (const [key, change] of changes) {
      if (!checkNew(key, change)) continue;
      const row = await readReport(deps, change);
      if (row === null) {
        turns.delete(key);
        continue;
      }
      candidates.push({ key, change, row });
    }
    if (candidates.length === 0) continue;
    // A watch can save while the transcript reads. Check again before stdout.
    await refreshMarks();
    history = answerHistory(memory, sessions, isGone);
    if (deps.parentPid() !== parent) return finish(parentGone);
    const rows: ReportRow[] = [];
    const reports = new Map<string, WatchMark>();
    const gone = new Map<string, WatchMark>();
    const retire = new Set<string>();
    for (const { key, change, row } of candidates) {
      if (!checkNew(key, change)) continue;
      rows.push(row);
      if (change.state === 'ended') {
        const mark = memory.marks.get(key);
        if (mark !== undefined) {
          gone.set(key, mark);
          if (mark.atMs !== null && !history.shared.has(mark.sessionId) && isGone(change.identity.pid)) retire.add(key);
        }
      } else {
        const prior = priorFor(memory, history, key, change.mark.sessionId);
        reports.set(key, { ...change.mark, atMs: newerTime(change.mark.atMs, answerTimeOf(prior, change.mark.sessionId)) });
      }
    }
    if (rows.length > 0) return finish({ result: 'changed', header: 'CHANGED:', code: 0 }, rows, reports, gone, retire);
  }
  return finish({ result: 'timeout', header: 'TIMEOUT: no new session state', code: 124 });
};
