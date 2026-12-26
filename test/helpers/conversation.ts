import type { LastSeenChange } from '../../src/workers/last-seen.js';
import type { FakeDeps } from './fake-deps.js';

/** The variable that names the folder of Claude Code in a test. */
export const CLAUDE_ENV = { CLAUDE_CONFIG_DIR: '/claude' } as const;

/** The file of a saved conversation. Claude Code makes it at the first prompt of the session. */
export const conversationFile = (sessionId: string): string => `/claude/projects/-h-node/${sessionId}.jsonl`;

export const seedConversations = (deps: Pick<FakeDeps, 'seed'>, ...sessionIds: readonly string[]): void => {
  for (const id of sessionIds) deps.seed(conversationFile(id), '{}\n');
};

/** The last hook event of a session: a finished turn, or the start for a session that never got a prompt. */
export const lastEventOf = (prompted: boolean): LastSeenChange =>
  prompted ? { kind: 'event', event: 'Stop' } : { kind: 'event', event: 'SessionStart', startSource: 'startup' };
