import type { CliResult } from '../cli/errors.js';
import { readNodeIdentity } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import type { CommandName } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { liveSessionNodeId, resolveLiveSession, type LiveSession } from '../sessions/live.js';

export const findSession = async (
  deps: Deps, sessions: readonly LiveSession[], id: string, registry: RecipeRegistry, command: CommandName,
): Promise<CliResult<LiveSession>> => {
  if (sessions.some((row) => row.paneId === id || row.name === id)) return resolveLiveSession(sessions, id);
  const node = await liveSessionNodeId(deps, undefined, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry), command);
  return node.ok ? resolveLiveSession(sessions, id, node.value) : node;
};
