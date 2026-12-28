import { WORKER_SECTION_LINES } from './coordinator.js';

export const MANAGER_LINES: readonly string[] = [
  '# {{Manager}} instructions',
  '',
  'This folder is a {{program}} {{node}}. A Claude session that starts here is a {{manager}}.',
  'The children of this {{node}} are other {{node}}s. The {{owner}} talks to the {{manager}}.',
  '',
  '## Children',
  '',
  '- The children are the {{node}}s that `{{childrenKey}}` lists in `{{configFile}}`.',
  '- A child can be on each layer. This {{node}} can also have {{worker}}s, and a {{worker}} is not a child.',
  '- `{{nodeSendCommand}}` puts a task file in the inbox of a child and prints the file and the session name of the child.',
  '- `{{sendCommand}} <session> {{fileFlag}} FILE` gives that session a line that names the file.',
  '',
  ...WORKER_SECTION_LINES,
];
