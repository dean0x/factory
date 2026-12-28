import type { CliResult } from '../cli/errors.js';
import { readNodeId } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { roles, sessionNames, type CommandName } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { liveSessionNodeId, resolveLiveSession, type LiveSession } from '../sessions/live.js';

export interface FoundSession {
  readonly session: LiveSession;
  /** The ID is the exact name of `session`, and also the ID of a worker in these other panes. */
  readonly workers: readonly LiveSession[];
}

const alone = (found: CliResult<LiveSession>): CliResult<FoundSession> =>
  found.ok ? ok({ session: found.value, workers: [] }) : found;

export const panesOf = (sessions: readonly LiveSession[]): string => sessions.map(({ paneId }) => paneId ?? '(no pane)').join(', ');

export const sharedSessionWarning = ({ session, workers }: FoundSession): string | null => workers.length === 0 ? null :
  `this is the session in ${panesOf([session])}; the ID is also the ID of the ${roles.worker} in ${panesOf(workers)}`;

/** The deps for a search of the factory folder that only helps: the command does not act on that factory, so nothing names it. */
export const withoutWarnings = (deps: Deps): Deps => ({ ...deps, warn: () => undefined });

export const findSession = async (
  deps: Deps, sessions: readonly LiveSession[], id: string, registry: RecipeRegistry, command: CommandName,
): Promise<CliResult<FoundSession>> => {
  const byPane = sessions.some(({ paneId }) => paneId === id);
  const exact = byPane || sessions.some(({ name }) => name === id) ? resolveLiveSession(sessions, id) : null;
  // Only a session with this end of its name can be the worker. Without one, an exact match needs no factory folder.
  if (exact !== null && (byPane || !exact.ok || !sessions.some(({ name }) => name?.endsWith(`_${id}`)))) return alone(exact);
  const node = await liveSessionNodeId(exact === null ? deps : withoutWarnings(deps), undefined, (readDeps, folder) => readNodeId(readDeps, folder, registry), command);
  if (!node.ok) return node;
  if (exact === null) return alone(resolveLiveSession(sessions, id, node.value));
  const worker = node.value === null ? null : sessionNames.worker(node.value, id);
  const { paneId } = exact.value;
  return ok({
    session: exact.value,
    workers: worker?.ok !== true ? [] : sessions.filter((row) => row.name === worker.value && (paneId === null || row.paneId !== paneId)),
  });
};
