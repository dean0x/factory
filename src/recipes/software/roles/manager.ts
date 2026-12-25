import { WORKER_SECTION_LINES } from './coordinator.js';

export const MANAGER_LINES: readonly string[] = [
  '# {{Manager}} instructions',
  '',
  'This folder is a {{program}} {{node}}. A Claude session that starts here is a {{manager}}.',
  'The children of this {{node}} are {{node}}s on the layer just below it. The {{owner}} talks to the {{manager}}.',
  '',
  '## Children',
  '',
  '- The children are the {{node}}s that `{{childrenKey}}` lists in `{{configFile}}`.',
  '- Every child {{node}} is on the layer just below this layer. This {{node}} can also have {{worker}}s, and a {{worker}} is not a child.',
  '- `{{nodeSendCommand}}` puts a task file in the inbox of a child and prints the session name of the child. Then send one `SendMessage` that names the file.',
  '',
  ...WORKER_SECTION_LINES,
];
