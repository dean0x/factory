import { env } from '../names.js';

const OWN_COMPACT = `- \`{{sendCommand}} "$${env.tmuxPane}" {{compactFlag}}\` queues a compact in this pane.`;
const NOTE_AFTER_CLEAR_OR_COMPACT = '- After a clear or a compact, run `{{noteCommand}}` and read your resume file.';

export const CONTEXT_LINES: readonly string[] = [
  '# Context',
  '',
  '- The CONTEXT column of `{{workerListCommand}}` shows the percent of the model window that each {{worker}} uses. With `{{jsonFlag}}`, the key is `contextPct`.',
  '- `{{sendCommand}} ID {{clearFlag}} "text"` clears a session, then sends the text.',
  '- `{{sendCommand}} ID {{compactFlag}}` sends a compact to a session that is idle.',
  OWN_COMPACT,
  '- Your resume file is `{{resumeDir}}{{nodeId}}.md`.',
  NOTE_AFTER_CLEAR_OR_COMPACT,
];

export const WORKER_CONTEXT_LINES: readonly string[] = [
  '# Context',
  '',
  '- Your row in `{{workerListCommand}} {{jsonFlag}}` shows the percent of the model window that you use.',
  OWN_COMPACT,
  '- Your resume file is `${{inboxEnv}}/{{resumeFile}}`.',
  NOTE_AFTER_CLEAR_OR_COMPACT,
];
