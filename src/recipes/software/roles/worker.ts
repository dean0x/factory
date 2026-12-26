import { decideWords, relayWords } from '../../../names.js';

export const WORKER_LINES: readonly string[] = [
  '# {{Worker}} instructions',
  '',
  '## Reports and questions',
  '',
  '- The {{coordinator}} session has the name `{{nodeId}}`. Send your report and your questions to that session with `SendMessage`.',
  `- A line \`${relayWords.pointer('D-n')}\` in your session points to a closed {{requestWord}}. \`{{decideCommand}} ${decideWords.read} D-n {{jsonFlag}}\` shows it.`,
  '',
  '## Assignments',
  '',
  'Your assignment files are in the folder that `{{inboxEnv}}` names. Read them at the start of each session and after a clear.',
  'Keep each `SendMessage` short. Put long text in a file in that folder, and name the file.',
  '',
  '## Review results',
  '',
  '- A dismiss deletes your inbox folder. It also deletes a work copy that {{program}} made, with its ignored files. A folder of the user stays. Put each review result in a file in the inbox folder. Name it in your report.',
  '- The {{coordinator}} keeps the file in `{{reviewsDir}}`. Files not copied there are lost at dismiss.',
];
