import type { Deps } from '../core/deps.js';
import { lastSeen, program, roles } from '../names.js';
import { findConversation } from '../sessions/transcript.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { neverPrompted, type LastSeen } from './last-seen.js';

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
  const who = workerId === null ? `the ${roles.coordinator}` : `the ${roles.worker} ${workerId}`;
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
