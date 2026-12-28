import { decideWords } from '../../../names.js';

export const WORKER_LINES: readonly string[] = [
  '# {{Worker}} instructions',
  '',
  '## Reports and questions',
  '',
  '- The {{coordinator}} session has the name `{{nodeId}}`. `{{sendCommand}} {{nodeId}} TEXT` gives it a text.',
  '- `{{sendCommand}} {{nodeId}} {{fileFlag}} FILE` gives it a line that names the file.',
  '- `{{sendCommand}} ID {{fileFlag}} -` reads a long task from standard input.',
  `- \`{{decideCommand}} ${decideWords.read} D-n {{jsonFlag}}\` shows the answer to a closed {{requestWord}}.`,
  '',
  '## Assignments',
  '',
  'Read your assignment files in `${{inboxEnv}}` at each session start and after a clear.',
  '',
  '## Dismiss',
  '',
  '- A dismiss moves your inbox and your notes to a new folder in `{{reviewsDir}}`.',
  '- It removes a work copy that {{program}} made, with its ignored files. A folder of the user stays.',
];
