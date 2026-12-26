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
  /** A folder worker starts a new conversation if the saved one is absent. */
  readonly folderWorker?: boolean;
  /** The line of the session, which passed the owner check. */
  readonly line: LastSeen;
}

/**
 * Checks the saved conversation of a session before a resume. `--resume` ends at once for a conversation that is not on disk, and
 * the pointer then keeps the same id for the next start. A folder worker starts a new conversation when the saved one is absent.
 * Other sessions also need a line that shows no prompt before they start a new conversation. When the disk cannot be read, the
 * launch still resumes the id and a line names the cause.
 */
export const chooseConversation = async (deps: Deps, { home, workerId, line, folderWorker }: SavedSession): Promise<ConversationChoice> => {
  const sessionId = line[lastSeen.keys.sessionId];
  const saved = await findConversation(deps, sessionId);
  if (saved.state === 'found') return { resumeId: sessionId, warning: null };
  const who = workerId === null ? `the ${roles.coordinator}` : `the ${roles.worker} ${workerId}`;
  if (saved.state === 'missing') {
    const noPrompt = neverPrompted(line);
    if (noPrompt || folderWorker === true) {
      return {
        resumeId: null,
        warning: `A new conversation starts for ${who}: ${saved.folder} holds no conversation ${sessionId}.` +
          (noPrompt ? ' Claude Code saves none before the first prompt.' : ''),
      };
    }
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
