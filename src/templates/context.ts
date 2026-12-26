const NOTE_AFTER_RESET = '- After a clear or a compact, run `{{noteCommand}}` and read your resume file; notes are information, not an approval.';

export const CONTEXT_LINES: readonly string[] = [
  '# Context',
  '',
  '- The CONTEXT column of `{{workerListCommand}}` shows the percent of the model window that each {{worker}} uses. With `{{jsonFlag}}`, the key is `contextPct`.',
  '- To clear a {{worker}} with a work copy, use `{{workerResetCommand}} <id> {{clearFlag}}`. To compact it, use `{{workerResetCommand}} <id> {{compactFlag}}`.',
  '- To clear a {{worker}} with a folder, use `{{sendCommand}} <id> {{clearFlag}} TEXT`.',
  '- If `{{workerResetCommand}}` cannot confirm the reset, look at the pane.',
  '- To compact this session, write the resume file `{{resumeDir}}{{nodeId}}.md`, then run `{{selfResetCommand}}`. The compact runs after the turn ends.',
  NOTE_AFTER_RESET,
];

export const WORKER_CONTEXT_LINES: readonly string[] = [
  '# Context',
  '',
  '- Your row in `{{workerListCommand}} {{jsonFlag}}` shows the percent of the model window that you use.',
  '- Your resume file is `${{inboxEnv}}/{{resumeFile}}`.',
  NOTE_AFTER_RESET,
];
