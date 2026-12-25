export const CONTEXT_LINES: readonly string[] = [
  '# Context',
  '',
  '- The CONTEXT column of `{{workerListCommand}}` shows the percent of the model window that each {{worker}} uses. With `{{jsonFlag}}`, the key is `contextPct`.',
  '- To clear a {{worker}}, use `{{workerResetCommand}} <id> {{clearFlag}}`. To compact it, use `{{workerResetCommand}} <id> {{compactFlag}}`.',
  '- If `{{workerResetCommand}}` cannot confirm the reset, look at the pane.',
  '- To compact this session, write the resume file `{{resumeDir}}{{nodeId}}.md`, then run `{{selfResetCommand}}`. The compact runs after the turn ends. Then read the resume file.',
];

export const WORKER_CONTEXT_LINES: readonly string[] = [
  '# Context',
  '',
  '- Your row in `{{workerListCommand}} {{jsonFlag}}` shows the percent of the model window that you use.',
  '- Your resume file is `${{inboxEnv}}/{{resumeFile}}`.',
];
