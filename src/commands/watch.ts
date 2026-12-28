import { failure, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { agentSessionList, commands, env, schemaIds } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { listLiveSessions, listQuestionSessions, type LiveSession } from '../sessions/live.js';
import { readLastAnswer, readWatchTurn, type WatchTurn } from '../sessions/transcript.js';
import {
  readWatchMemory, saveWatchMemory, watchIdentity, watchKey, watchMemoryPath,
  type WatchIdentity, type WatchMark, type WatchMarkState, type WatchUpdates,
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
  | { readonly state: ReportState; readonly session: LiveSession; readonly identity: WatchIdentity; readonly mark: WatchMark; readonly path: string | null };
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

const listSessions = async (deps: Deps): Promise<CliResult<readonly LiveSession[]>> => {
  const listed = await listLiveSessions(deps);
  if (!listed.ok) return listed;
  const live = listed.value.filter(({ stat }) => stat !== null && !stat.startsWith('Z'));
  const questions = await listQuestionSessions(deps, live);
  return questions.ok ? ok([...live, ...questions.value]) : questions;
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

const markOf = (session: LiveSession, turn: WatchTurn): WatchMark => {
  if (session.state === states.waiting) return { state: 'waits', atMs: turn.turnAtMs };
  if (session.state === states.idle || session.state === states.shell || (session.state === states.busy && turn.turnEnded)) {
    return turn.answerAtMs === null ? { state: 'ready', atMs: null } : { state: 'done', atMs: turn.answerAtMs };
  }
  return { state: 'seen', atMs: null };
};

const isChange = (mark: WatchMark, prior: WatchMark | undefined, known: boolean): mark is WatchMark & { state: Exclude<ReportState, 'ended'> } => {
  switch (mark.state) {
    case 'seen': return false;
    case 'ready': return !known;
    case 'done': return prior?.atMs == null || (mark.atMs !== null && mark.atMs > prior.atMs);
    case 'waits': return prior?.state !== 'waits' || (mark.atMs !== null && (prior.atMs === null || mark.atMs > prior.atMs));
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
  for (const { name, pane, pid, state, waitingFor, question, text, cut } of sessions) {
    const identity = labelOf(name, pane, pid);
    const label = state === 'ended' && name === null && pane !== null ? `${identity} (PID ${pid})` : identity;
    const details = [waitingFor, question].filter((part) => part !== null).join(' | ');
    lines.push({ level: 'text', text: `${label} ${state}${details === '' ? '' : ` ${details}`}`, alwaysPrint: true });
    if (text !== null) lines.push({ level: 'text', text, alwaysPrint: true });
    if (cut) lines.push({ level: 'text', text: answerCutText, alwaysPrint: true });
  }
  const json = { schema: schemaIds.watch, result: poll.result, sessions, ...(warnings.length === 0 ? {} : { warnings }) };
  return { lines, json, warnings, failed: poll.code !== 0, exitCode: poll.code, afterOutput };
};

const stillNew = (key: string, change: Change, earlier: Marks, latest: Marks): boolean => {
  if (change.state === 'ended') return !earlier.has(key) || latest.has(key);
  const current = latest.get(key);
  if (change.state === 'done' && change.mark.atMs === null) {
    const before = earlier.get(key);
    return current?.state === before?.state && current?.atMs === before?.atMs;
  }
  return isChange(change.mark, current, latest.has(key));
};

export const runWatch = async (deps: Deps, ids: readonly string[], registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const parent = deps.parentPid();
  const pane = deps.env[env.tmuxPane] ?? '';
  const path = watchMemoryPath(deps, pane, parent);
  if (path === null) return failure('cannot find the user state folder');
  const start = deps.now().getTime();
  const pids = await callerProcesses(deps, parent);
  const original = await readWatchMemory(deps, path);
  let prior: Marks = original ?? new Map();
  const seed = original === null && ids.length === 0 ? new Map<string, WatchMark>() : null;
  let seedSaved = false;
  const known = new Set(prior.keys());
  const isOther = (session: WatchIdentity): boolean => (pane === '' || session.paneId !== pane) && !pids.has(session.pid);
  const turns = new Map<string, WatchTurn>();
  let selected: ReadonlySet<string> | null = null;
  let warnings: readonly string[] = [];
  let previous = new Map<string, LiveSession>();
  let first = true;
  let failed = 0;

  const finish = (
    poll: Poll, sessions: readonly ReportRow[] = [], reports: Marks = new Map(), gone: Marks = new Map(),
  ): CliResult<CommandOutput> => {
    const updates: WatchUpdates = { seed: first || seedSaved ? null : seed, reports, before: prior, gone };
    return ok(outputOf(poll, sessions, warnings, () => saveWatchMemory(deps, path, updates)));
  };
  const parentGone: Poll = { result: 'parent-gone', header: 'PARENT-GONE: the parent process ended', code: 3 };
  const refreshMarks = async (): Promise<void> => {
    prior = await readWatchMemory(deps, path) ?? prior;
    for (const key of prior.keys()) known.add(key);
  };
  for (let check = 0; check <= capMs / intervalMs; check += 1) {
    if (check > 0) {
      const wait = start + check * intervalMs - deps.now().getTime();
      if (wait > 0) await deps.sleep(wait);
    }
    if (deps.parentPid() !== parent) return finish(parentGone);
    if (deps.now().getTime() > start + capMs) break;
    const listed = await listSessions(deps);
    if (!listed.ok) {
      failed += 1;
      if (failed >= maxListFailures) return failure('cannot read the session list');
      continue;
    }
    failed = 0;
    const live = listed.value.filter(isOther);
    if (first && ids.length > 0) {
      const found = await pickSessions(deps, live, ids, registry);
      if (!found.ok) return found;
      ({ keys: selected, warnings } = found.value);
    }
    const current = new Map(live.map((session) => [watchKey(session), session] as const).filter(([key]) => selected === null || selected.has(key)));
    const changes = new Map<string, Change>();
    for (const [key, session] of previous) {
      if (current.has(key)) continue;
      const path = turns.get(key)?.path;
      changes.set(key, { session, identity: session, state: 'ended', ...(path == null ? {} : { path }) });
      turns.delete(key);
      seed?.delete(key);
    }
    if (selected === null) {
      for (const key of prior.keys()) {
        if (current.has(key) || changes.has(key)) continue;
        const identity = watchIdentity(key);
        if (identity !== null && isOther(identity)) changes.set(key, { session: null, identity, state: 'ended' });
      }
    }
    for (const [key, session] of current) {
      const last = previous.get(key);
      const sameFile = last?.sessionId === session.sessionId && last.cwd === session.cwd;
      if (!sameFile) turns.delete(key);
      const turn = await readWatchTurn(deps, session, turns.get(key));
      if (!turn.ok) continue;
      turns.set(key, turn.value);
      const { path, size } = turn.value;
      const mark = markOf(session, turn.value);
      if (first && seed !== null && mark.state !== 'waits') {
        seed.set(key, mark);
      } else if (mark.state === 'ready' && size === null && sameFile && last.state === states.busy && session.state === states.idle) {
        changes.set(key, { session, identity: session, state: 'done', mark: { state: 'done', atMs: null }, path });
      } else if (isChange(mark, prior.get(key) ?? seed?.get(key), known.has(key))) {
        changes.set(key, { session, identity: session, state: mark.state, mark, path });
      }
      known.add(key);
    }
    if (first && seed !== null) {
      // These rows need no report. Keep them if this watch stops before its next poll.
      const saved = await saveWatchMemory(deps, path, { seed, reports: new Map(), before: prior, gone: new Map() });
      seedSaved = saved.ok;
      if (seedSaved) prior = new Map(seed);
    }
    first = false;
    previous = current;
    if (deps.parentPid() !== parent) return finish(parentGone);
    if (changes.size === 0) continue;

    const earlier = prior;
    await refreshMarks();
    const candidates = [];
    for (const [key, change] of changes) {
      if (!stillNew(key, change, earlier, prior)) continue;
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
    if (deps.parentPid() !== parent) return finish(parentGone);
    const rows: ReportRow[] = [];
    const reports = new Map<string, WatchMark>();
    const gone = new Map<string, WatchMark>();
    for (const { key, change, row } of candidates) {
      if (!stillNew(key, change, earlier, prior)) continue;
      rows.push(row);
      if (change.state === 'ended') {
        const mark = prior.get(key);
        if (mark !== undefined) gone.set(key, mark);
      } else {
        reports.set(key, change.mark);
      }
    }
    if (rows.length > 0) return finish({ result: 'changed', header: 'CHANGED:', code: 0 }, rows, reports, gone);
  }
  return finish({ result: 'timeout', header: 'TIMEOUT: no new session state', code: 124 });
};
