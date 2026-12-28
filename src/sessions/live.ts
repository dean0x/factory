import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { failure, usageError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { isMissingHome } from '../core/home-index.js';
import { locateHomeFolder } from '../core/home.js';
import { activeClaudeFolderOf } from '../core/paths.js';
import { ok, type Result } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { agentPaneListArgs, allPaneListArgs, parseAgentPanes, parsePaneList, type AgentPane, type PaneRow, type TmuxArgs } from '../launch/tmux.js';
import { agentSessionList, flags, flagText, sessionNames, values, type CommandText } from '../names.js';
import { parseJsonText } from '../state/load.js';
import { showsTrustQuestion } from '../workers/confirm.js';

const pidSchema = z.number().int().positive().max(2_147_483_647);
const stateSchema = z.enum(agentSessionList.states);
const rowSchema = z.object({
  kind: z.literal('interactive'),
  pid: pidSchema,
  cwd: z.string().max(4096).refine((path) => isAbsolute(path) && !path.includes('\0')),
  sessionId: z.string().min(1).max(128),
  name: z.string().max(256).nullish(),
  status: stateSchema.catch(agentSessionList.states.unknown),
  waitingFor: z.string().max(1024).nullish().catch(null),
});
const listSchema = z.array(z.unknown());
const waitStatusSchema = rowSchema.pick({ sessionId: true }).extend({
  status: z.literal(agentSessionList.states.waiting),
  statusUpdatedAt: z.number().int().nonnegative(),
});
const maxStatusBytes = 16 * 1024;

export interface LiveSession {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string;
  readonly name: string | null;
  readonly state: z.infer<typeof stateSchema>;
  readonly waitingFor: string | null;
  readonly paneId: string | null;
  /** The state from ps, or null when the process is gone. */
  readonly stat: string | null;
}

/** The time of the current dialog, if the live status file confirms the session. */
export const readWaitTime = async (deps: Deps, session: LiveSession): Promise<number | null> => {
  if (session.sessionId === '' || session.state !== agentSessionList.states.waiting) return null;
  const folder = activeClaudeFolderOf(deps);
  if (folder === null || !pidSchema.safeParse(session.pid).success) return null;
  const file = await deps.fs.readTextLimited(join(folder, agentSessionList.statusFolder, agentSessionList.statusFile(session.pid)), maxStatusBytes);
  if (!file.ok) return null;
  const json = parseJsonText(file.value);
  const status = json.ok ? waitStatusSchema.safeParse(json.value) : null;
  return status?.success && status.data.sessionId === session.sessionId ? status.data.statusUpdatedAt : null;
};

const readRows = async (deps: Deps): Promise<CliResult<readonly z.infer<typeof rowSchema>[]>> => {
  const list = await deps.run(values.agent, [agentSessionList.subcommand, flagText(flags.json)], { timeoutMs: agentSessionList.timeoutMs });
  if (!list.ok) return list;
  const { exitCode, stdout } = list.value;
  if (exitCode !== 0) return failure('cannot read the session list');
  const json = parseJsonText(stdout);
  const rows = json.ok ? listSchema.safeParse(json.value) : null;
  if (rows === null || !rows.success) return failure('cannot read the session list');
  return ok(rows.data.flatMap((value) => {
    const row = rowSchema.safeParse(value);
    return row.success ? [row.data] : [];
  }));
};

const noTmuxServer = /^(?:no server running\b|error connecting to [^\r\n]+ \((?:No such file or directory|Connection refused)\))/;

/** The text of one pane list. No tmux and no server give an empty list. */
const readPaneList = async (deps: Deps, args: TmuxArgs): Promise<CliResult<string>> => {
  const list = await deps.run(toolNames.tmux, args, { inheritEnv: true, timeoutMs: agentSessionList.timeoutMs });
  if (!list.ok) return list.error.message === `cannot run ${toolNames.tmux}: ENOENT` ? ok('') : list;
  if (list.value.exitCode !== 0) {
    return noTmuxServer.test(list.value.stderr) ? ok('') : failure('cannot read the list of panes');
  }
  return ok(list.value.stdout);
};

const readPaneIds = async (deps: Deps): Promise<CliResult<ReadonlyMap<number, string | null>>> => {
  const list = await readPaneList(deps, allPaneListArgs());
  if (!list.ok) return list;
  const panes = new Map<number, string | null>();
  for (const row of parsePaneList(list.value)) addPane(panes, row);
  return ok(panes);
};

/** A linked window can list the same pane more than once. Two different panes are not a match. */
const addPane = (panes: Map<number, string | null>, row: PaneRow): void => {
  if (row.dead) return;
  const prior = panes.get(row.pid);
  panes.set(row.pid, prior === undefined || prior === row.paneId ? row.paneId : null);
};

interface ProcessRow {
  readonly parent: number;
  readonly stat: string;
}

const processLine = /^([1-9][0-9]{0,9})\s+([0-9]{1,10})\s+([A-Za-z?][A-Za-z+<>-]{0,15})$/;

const readProcesses = async (deps: Deps, pids: ReadonlySet<number>): Promise<CliResult<ReadonlyMap<number, ProcessRow>>> => {
  const args = ['-p', [...pids].join(','), '-o', 'pid=', '-o', 'ppid=', '-o', 'stat='];
  const list = await deps.run(toolNames.ps, args, { timeoutMs: agentSessionList.timeoutMs });
  if (!list.ok) return list;
  const { exitCode, stdout, stderr } = list.value;
  const rows = new Map<number, ProcessRow>();
  if (exitCode === 1 && stdout === '' && stderr === '') return ok(rows);
  if (exitCode !== 0) return failure('cannot read the session processes');
  for (const line of stdout.split('\n')) {
    const match = processLine.exec(line.trim());
    if (match === null) continue;
    const [, pid, parent, stat = ''] = match;
    rows.set(Number(pid), { parent: Number(parent), stat });
  }
  return ok(rows);
};

/** Read the sessions and their pane and process facts. No Factory folder is needed. */
export const listLiveSessions = async (deps: Deps): Promise<CliResult<readonly LiveSession[]>> => {
  const read = await readRows(deps);
  if (!read.ok || read.value.length === 0) return read.ok ? ok([]) : read;
  const [panes, processes] = await Promise.all([readPaneIds(deps), readProcesses(deps, new Set(read.value.map(({ pid }) => pid)))]);
  if (!panes.ok) return panes;
  if (!processes.ok) return processes;
  return ok(read.value.map((row) => {
    const process = processes.value.get(row.pid);
    const direct = panes.value.get(row.pid);
    const paneId = direct === undefined && process !== undefined ? panes.value.get(process.parent) : direct;
    return {
      pid: row.pid, cwd: row.cwd, sessionId: row.sessionId, name: row.name || null,
      state: row.status, waitingFor: row.status === agentSessionList.states.waiting ? row.waitingFor ?? null : null,
      stat: process?.stat ?? null, paneId: paneId ?? null,
    };
  }));
};

/**
 * Read live Factory panes and the folder questions in them. Claude Code gives no list row before the answer, so a folder
 * question uses the pane PID and has no session ID. Skip screen reads for panes with a session row.
 */
export const readQuestionPanes = async (deps: Deps, listed: readonly LiveSession[]): Promise<CliResult<{
  readonly panes: ReadonlyMap<string, AgentPane>;
  readonly sessions: readonly LiveSession[];
}>> => {
  const list = await readPaneList(deps, agentPaneListArgs());
  if (!list.ok) return list;
  const known = new Set(listed.map(({ paneId }) => paneId));
  const panes = new Map(parseAgentPanes(list.value).map((pane) => [pane.paneId, pane]));
  const sessions: LiveSession[] = [];
  for (const { paneId, pid, node, worker } of panes.values()) {
    if (known.has(paneId) || !(await showsTrustQuestion(deps, paneId))) continue;
    const name = worker === null ? sessionNames.coordinator(node) : sessionNames.worker(node, worker);
    sessions.push({
      pid, cwd: '', sessionId: '', name: name.ok ? name.value : null, state: agentSessionList.states.waiting,
      waitingFor: `folder question in pane ${paneId}; answer it there`, stat: null, paneId,
    });
  }
  return ok({ panes, sessions });
};

export const listQuestionSessions = async (deps: Deps, listed: readonly LiveSession[]): Promise<CliResult<readonly LiveSession[]>> => {
  const read = await readQuestionPanes(deps, listed);
  return read.ok ? ok(read.value.sessions) : read;
};

/** Reads the node id of the config file in a folder. The error is the reason when the file gives no id. */
type NodeIdReader = (deps: Deps, home: string) => Promise<Result<string, string>>;

/** Read the node id for a short worker name. Only an absent implicit home is not an error. */
export const liveSessionNodeId = async (
  deps: Deps, home: string | undefined, readId: NodeIdReader, command: CommandText,
): Promise<CliResult<string | null>> => {
  const located = await locateHomeFolder(deps, home, command);
  if (!located.ok) return home === undefined && isMissingHome(located.error) ? ok(null) : located;
  const id = await readId(deps, located.value);
  return id.ok ? id : failure(id.error);
};

/** Match a pane id, an exact name, then a short worker name. A match does not authorize keys. */
export const resolveLiveSession = (
  sessions: readonly LiveSession[], id: string, nodeId: string | null = null,
): CliResult<LiveSession> => {
  let matches = sessions.filter((row) => row.paneId === id);
  if (matches.length === 0) matches = sessions.filter((row) => row.name === id);
  if (matches.length === 0 && nodeId !== null) {
    const name = sessionNames.worker(nodeId, id);
    if (name.ok) matches = sessions.filter((row) => row.name === name.value);
  }
  if (matches.length > 1) return usageError(`more than one session matches: ${matches.map((row) => row.paneId ?? '(no pane)').join(', ')}`);
  const [match] = matches;
  return match === undefined ? usageError('no session matches') : ok(match);
};
