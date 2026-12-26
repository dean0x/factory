import { decideWords, relayWords } from '../../../names.js';

export const WORKER_LINES: readonly string[] = [
  '# {{Worker}} instructions',
  '',
  '## Reports and questions',
  '',
  '- The {{coordinator}} session has the name `{{nodeId}}`. Send it reports and questions with `SendMessage`.',
  `- For the line \`${relayWords.pointer('D-n')}\`, run \`{{decideCommand}} ${decideWords.read} D-n {{jsonFlag}}\`.`,
  '',
  '## Assignments',
  '',
  'Read your assignment files in `${{inboxEnv}}` at each session start and after a clear.',
  'Keep each `SendMessage` short. Put long text in a file there and name it.',
  '',
  '## Review results',
  '',
  '- A dismiss deletes your inbox and a work copy that {{program}} made, with its ignored files. It never removes a folder of the user. Put each review result in an inbox file. Name it in your report.',
  '- The {{coordinator}} keeps it in `{{reviewsDir}}`. Files not copied there are lost at dismiss.',
];
