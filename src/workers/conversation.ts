import type { Deps } from '../core/deps.js';
import { lastSeen, program, roles } from '../names.js';
import { findConversation } from '../sessions/transcript.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { isLineLost, neverPrompted, readSessionPointer, type LastSeen } from './last-seen.js';
import { listWorkerRecords } from './registry.js';

/** The conversation that a launch continues, or null for a new one, and the line that tells the person about a new or an unread one. */
export interface ConversationChoice {
  readonly resumeId: string | null;
  readonly warning: string | null;
}

export interface SavedSession {
  readonly home: string;
  /** The worker of the session, or null for the coordinator. */
  readonly workerId: string | null;
  /** The line of the session, which passed the owner check. */
  readonly line: LastSeen;
}

/** The owner of a session in a text: the worker by its id, or the coordinator. */
export const ownerName = (workerId: string | null): string =>
  workerId === null ? `the ${roles.coordinator}` : `the ${roles.worker} ${workerId}`;

/**
 * Checks the saved conversation of a session before a resume. `--resume` ends at once for a conversation that is not on disk, and
 * the pointer then keeps the same id for the next start. So a session with no prompt gets a new conversation, and the hook of the new
 * session writes the new id. Two facts must agree: the line of the session shows no prompt, and the disk holds no conversation. The
 * disk alone is no proof: this process can use another Claude Code folder than the pane, or a disk can be absent. In each other case
 * the launch still resumes the id, and a line names the cause.
 */
export const chooseConversation = async (deps: Deps, { home, workerId, line }: SavedSession): Promise<ConversationChoice> => {
  const sessionId = line[lastSeen.keys.sessionId];
  const saved = await findConversation(deps, sessionId);
  if (saved.state === 'found') return { resumeId: sessionId, warning: null };
  const who = ownerName(workerId);
  if (saved.state === 'missing' && neverPrompted(line)) {
    return {
      resumeId: null,
      warning: `A new conversation starts for ${who}: ${saved.folder} holds no conversation ${sessionId}. Claude Code saves none before the first prompt.`,
    };
  }
  const cause =
    saved.state === 'missing'
      ? `${program} does not find the conversation ${sessionId} of ${who} in ${saved.folder}`
      : `${program} can not read the conversation ${sessionId} of ${who}: ${saved.reason}`;
  const pointer = workerId === null ? layoutOf(home).coordinatorLastSessionFile : workerPathsOf(home, workerId).lastSessionFile;
  return {
    resumeId: sessionId,
    warning: `${cause}. It keeps the conversation and tries to resume it. To start a new conversation, delete the file ${pointer}.`,
  };
};

/** The id in the pointer of the owner (null for the coordinator), or null when no valid pointer can be read. */
export const pointerIdOf = async (deps: Deps, home: string, workerId: string | null): Promise<string | null> => {
  const read = await readSessionPointer(deps, home, workerId);
  return read.ok && read.value.state === 'found' ? read.value.sessionId : null;
};

/**
 * True when the pointer of no other owner names the id. An absent or damaged pointer names none. A list of the workers, or a
 * pointer, that can not be read proves nothing, so it gives false.
 */
const namedByNoOther = async (deps: Deps, home: string, workerId: string | null, sessionId: string): Promise<boolean> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return false;
  // A folder with no valid record can hold a pointer too.
  const workers = [...listed.value.workers.map((record) => record.id), ...listed.value.invalid.map((folder) => folder.name)];
  for (const owner of [null, ...workers]) {
    if (owner === workerId) continue;
    const read = await readSessionPointer(deps, home, owner);
    if (!read.ok || (read.value.state === 'found' && read.value.sessionId === sessionId)) return false;
  }
  return true;
};

export interface LostSession {
  readonly home: string;
  /** The worker of the session, or null for the coordinator. */
  readonly workerId: string | null;
  /** The id that the pointer of the coordinator held before this run replaced it. It names the id as a pointer does. */
  readonly formerCoordinatorId?: string;
}

/** What the pointer gives for a session with no usable line: a launch by its id only, or the id that stays unused. */
export type RecoverableSession =
  | { readonly state: 'recoverable'; readonly choice: ConversationChoice & { readonly resumeId: string } }
  | { readonly state: 'not-recoverable'; readonly pointerId: string | null };

/**
 * A session whose line is lost resumes by the id of its own pointer only, when all of these are true: the line is gone, empty or
 * cut; the disk holds the conversation; and no other pointer names the id. In each other case nothing is resumed. No folder is
 * ever searched for another id.
 */
export const recoverableSessionOf = async (
  deps: Deps,
  { home, workerId, formerCoordinatorId }: LostSession,
): Promise<RecoverableSession> => {
  const sessionId = await pointerIdOf(deps, home, workerId);
  const refused = { state: 'not-recoverable', pointerId: sessionId } as const;
  if (sessionId === null || sessionId === formerCoordinatorId) return refused;
  if (!(await isLineLost(deps, home, sessionId))) return refused;
  if ((await findConversation(deps, sessionId)).state !== 'found') return refused;
  if (!(await namedByNoOther(deps, home, workerId, sessionId))) return refused;
  const warning =
    `The last-seen line of ${ownerName(workerId)} is empty, cut or gone. ${program} resumes the conversation ${sessionId} ` +
    'by its id only, and sends no text to the session.';
  return { state: 'recoverable', choice: { resumeId: sessionId, warning } };
};
