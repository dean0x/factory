import type { Deps } from '../core/deps.js';
import { program } from '../names.js';
import { findConversation } from '../sessions/transcript.js';

/** The conversation that a launch continues, or null for a new one, and the line that tells the person about a new or an unread one. */
export interface ConversationChoice {
  readonly resumeId: string | null;
  readonly warning: string | null;
}

/**
 * Checks the saved conversation of a session before a resume. `--resume` ends at once for a conversation that is not on disk, and
 * the pointer then keeps the same id for the next start. So a missing conversation gives a new one, and the hook of the new session
 * writes the new id. A conversation that can not be read is never dropped: the launch still resumes its id.
 * `who` names the session, for example `the coordinator`.
 */
export const chooseConversation = async (deps: Deps, who: string, sessionId: string): Promise<ConversationChoice> => {
  const saved = await findConversation(deps, sessionId);
  switch (saved.state) {
    case 'found':
      return { resumeId: sessionId, warning: null };
    case 'missing':
      return {
        resumeId: null,
        warning: `A new conversation starts for ${who}: ${saved.folder} holds no conversation ${sessionId}. Claude Code saves none before the first prompt.`,
      };
    case 'unread':
      return {
        resumeId: sessionId,
        warning: `${program} can not read the conversation ${sessionId} of ${who}: ${saved.reason}. It keeps the conversation and tries to resume it.`,
      };
    default: {
      const unreachable: never = saved;
      return unreachable;
    }
  }
};
