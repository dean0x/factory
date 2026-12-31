import type { CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { roles } from '../names.js';
import { showsInputBox } from './confirm.js';
import { readOwnCoordinatorSession, readOwnLastSeen } from './last-seen.js';
import { listPanes, readCoordinatorPane } from './panes.js';
import { openSessionsOf, type OpenSession, type RunState, type SessionNow, type SessionsNow } from './recovery-open.js';
import { recoveryRunIsLive, type RecoveryRecord } from './recovery-record.js';
import { readStopMark } from './stop-mark.js';

/**
 * What the files and the panes show now of the sessions of a recovery record, and which of its sessions are open. `status` and a
 * second `start` share it. It only reads.
 */

export const runStateOf = async (deps: Deps, record: RecoveryRecord): Promise<RunState> => {
  const live = await recoveryRunIsLive(deps, record);
  if (!live.ok) return 'unchecked';
  return live.value ? 'live' : 'ended';
};

/** The live pane and the own line of the coordinator now. The failure is a pane that can not be read. */
export const coordinatorNow = async (deps: Deps, home: string, node: string, sessionRuns: boolean): Promise<CliResult<SessionNow>> => {
  const pane = sessionRuns ? await readCoordinatorPane(deps, node) : ok(null);
  if (!pane.ok) return pane;
  const seen = await readOwnCoordinatorSession(deps, home);
  return ok({
    paneId: pane.value === null || pane.value.dead ? null : pane.value.paneId,
    line: seen.ok && seen.value.state === 'valid' ? seen.value.line : null,
  });
};

/** The live pane and the own line of each of these workers, in a session that runs. The failure is a list of the panes. */
export const workersNow = async (
  deps: Deps, home: string, session: string, ids: readonly string[],
): Promise<CliResult<ReadonlyMap<string, SessionNow>>> => {
  const panes = await listPanes(deps, session);
  if (!panes.ok) return panes;
  const now = new Map<string, SessionNow>();
  for (const id of ids) {
    const paneId = panes.value.find((row) => !row.dead && row.worker === id)?.paneId ?? null;
    const seen = await readOwnLastSeen(deps, home, id);
    now.set(id, { paneId, line: seen.ok && seen.value.state === 'valid' ? seen.value.line : null });
  }
  return ok(now);
};

/**
 * The session as one look at its pane leaves it, or null for closed. Only a session with `atInputBox` gets the look. A dialog, and
 * a read that fails, leave it as it is.
 */
const afterLook = async (deps: Deps, session: OpenSession): Promise<OpenSession | null> => {
  if (!('atInputBox' in session) || session.atInputBox === undefined) return session;
  if (!(await showsInputBox(deps, session.paneId))) return session;
  const { atInputBox, ...held } = session;
  return atInputBox === null ? null : { ...held, kind: atInputBox };
};

/**
 * The open sessions of the record (`openSessionsOf`). A stop mark closes the row of a worker, and so does a damaged mark. An
 * answered question closes with a look at the pane (`afterLook`).
 */
export const openSessionsNow = async (
  deps: Deps, home: string, record: RecoveryRecord, now: SessionsNow, run: RunState,
): Promise<readonly OpenSession[]> => {
  const open: OpenSession[] = [];
  for (const session of openSessionsOf(record, now, run)) {
    if (session.role === roles.worker && (await readStopMark(deps, home, session.id)).kind !== 'none') continue;
    const seen = await afterLook(deps, session);
    if (seen !== null) open.push(seen);
  }
  return open;
};
