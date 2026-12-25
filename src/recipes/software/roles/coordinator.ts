import { commandLines, commands, commandText, decideWords, flags, flagText } from '../../../names.js';
import { mergedStage, softwareStages } from '../board.js';
import { prFlags, prMergeCommand, prWatchCommand } from '../words.js';

const inCode = (words: readonly string[]): string[] => words.map((word) => `\`${word}\``);

/**
 * The worker section of the coordinator text. A manager that holds workers has the same section, so the commands read the same
 * on every layer. The lines name the session of a worker by the id of the node.
 */
export const WORKER_SECTION_LINES: readonly string[] = [
  '## {{Worker}}s',
  '',
  '- Each {{worker}} session has the name `{{nodeId}}_<id>`. Give a task with `SendMessage`.',
  '- `{{workerNewCommand}}` starts a {{worker}}. If its output names a trust question, tell the {{owner}} which pane waits.',
  '- `{{workerWatchCommand}}` reports a {{worker}} that finished a turn or that needs you. Run it as a background task. It ends at its first report, or after 24 hours with no change.',
  '- With `{{readyFlag}} <id>`, the watch reports that {{worker}} when it is ready.',
  '- Each line of a report ends with `{{lastCheckWord}} <time>`. With `{{sinceFlag}} <time>`, the next watch also reports each finish after that time.',
  '- A new watch stops the older watch at its next check. The older watch reports `{{replacedWord}}`.',
  '- A `{{paneGoneWord}}` report for a {{worker}} that you dismissed is expected.',
  '- `{{dismissCommand}} <id>` is a dry run. It lists the files that the free deletes. `{{dismissCommand}} <id> {{yesFlag}}` frees the {{worker}}. The branch stays.',
  `- \`{{dismissCommand}} <id> {{yesFlag}} ${flagText(flags.force)}\` also frees a {{worker}} with commits that are not pushed or with an open item. It never deletes changed files.`,
  '- The free deletes the inbox of the {{worker}}. First copy each review file that the {{worker}} named from `{{workersDir}}<id>/inbox/` to `{{reviewsDir}}`.',
];

/** The lines of the coordinator block. It lives in the coordinator folder, so every path in it is written from that folder. */
export const COORDINATOR_LINES: readonly string[] = [
  '# {{Coordinator}} instructions',
  '',
  'This folder is the {{coordinator}} folder of a {{program}} {{node}}. A Claude session that starts here is the {{coordinator}}. The {{program}} folder is the folder above this one.',
  '{{Worker}} sessions run on this machine. The {{coordinator}} ties the {{worker}}s into one plan. The {{owner}} talks to the {{coordinator}}.',
  '',
  ...WORKER_SECTION_LINES,
  '',
  '## Pull requests',
  '',
  `- \`${prWatchCommand} <number> ${flagText(prFlags.head)} <full SHA>\` watches the checks of a pull request. Run it as a background task. The first line of its output is the verdict.`,
  `- Use \`${prMergeCommand}\` for each merge. It records the merge on the board.`,
  '',
  '## State files',
  '',
  'All paths are relative to this folder.',
  '',
  '- `{{configFile}}`: the shared configuration. It is in the {{program}} folder, not in this folder.',
  '- `{{localConfigFile}}`: the personal configuration of the {{owner}}. A session uses a proxy only when this file names one. {{Program}} clears a stray `{{proxyEnv}}` from the shell before each launch.',
  '- `{{nodeFile}}`: the state version and the versions of the managed blocks.',
  '- `{{workerFile}}`: the instructions that every {{worker}} follows.',
  '- `{{boardFile}}`: the list of all open work.',
  '- `{{waitingFile}}`: the items that wait for the {{owner}}.',
  '- `{{decisionLogFile}}`: the decisions, and who gave each one if a name was given.',
  '- `{{lessonsFile}}`: your lessons.',
  '- `{{profileDir}}`: the principles from which you decide.',
  '- `{{roadmapsDir}}`: one roadmap for each track.',
  '- `{{ordersDir}}`: the tasks that the {{owner}} wrote.',
  '- `{{nodeInboxDir}}`: the files from a parent {{node}}. The header of each file names the sender.',
  '',
  '## Board',
  '',
  `- Use \`${commandText(commandLines.itemAdd)}\` to add an item. A repeat without \`${flagText(flags.id)}\` adds another item. ` +
    `Use \`${commandText(commandLines.itemUpdate)}\` to change fields, issues, state or stage in one edit. Use \`${flagText(flags.clear)}\` to remove an optional field. ` +
    `Use \`${commandText(commandLines.itemList)}\` to filter by track, epic or parent. Use \`${commandText(commandLines.itemDoc)}\` to add or remove a link. ` +
    `Use \`${commandText(commandLines.itemClose)}\` with \`${flagText(flags.result)}\` to set a result. ` +
    'To add a note to an item, run `{{itemNoteCommand}}`. To close an item with a reason, run `{{itemCloseWithReasonCommand}}`. ' +
    `If a board write stops, run \`${commandText(commandLines.stateRepair)}\`. ` +
    `If it lists a board file, run \`${commandText(commandLines.stateRepairUndo)}\`. ` +
    'If undo succeeds, repeat the board write that stopped. ' +
    'If there is no board file to repair, look at the board before you retry the write.',
  `- Use \`${commandText(commandLines.epicList)}\` to find epic IDs. Use \`${commandText(commandLines.epicAdd)}\` to add a record or move items from a label. ` +
    `Use \`${commandText(commandLines.epicUpdate)}\` to change a record. Use \`${commandText(commandLines.epicRemove)}\` if no item names the epic. ` +
    'Epic IDs, issues and results are display data.',
  `- \`${commandText(commands.track)}\` adds and lists tracks. A track groups items. ` +
    `Use \`${commandText(commandLines.trackUpdate)}\` to change a name. Use \`${commandText(commandLines.trackRemove)}\` if no open item names the track. ` +
    `\`${commandText(commands.request)}\` puts a question for the {{owner}} in \`{{waitingFile}}\`. ` +
    `Use \`${commandText(commandLines.requestUpdate)}\` to correct an open {{requestWord}} instead of a close and a new one. ` +
    `Use \`${commandText(commandLines.requestRank)}\` to change its place. ` +
    `Use \`${commandText(commandLines.requestDoc)}\` to add a link or use \`${flagText(flags.remove)}\` to remove it. ` +
    `\`${commandText(commands.queue)}\` sets the order of the finished work. ` +
    `Use \`${commandText(commandLines.queueRemove)}\` with the exact row name to remove a row.`,
  `- A stage shows where the work is. The stages of an item, in order, are ${inCode(softwareStages).join(', ')}. \`{{itemMoveCommand}}\` moves the stage.`,
  `- \`{{itemRecordCommand}}\` records a merged pull request. N is its number. A record sets the stage \`${mergedStage}\`, closes the item, and takes the item out of each queue. A second run for the same pull request makes no change.`,
  '- To take a {{worker}} off an item, run `{{itemUnassignCommand}}`. The item keeps its stage and its state, and it keeps a mark of the former {{worker}}.',
  '- The names `{{mergedPrHeadKey}}` and `{{unassignedFromKey}}` are reserved. {{program}} writes them. Never set them in a field.',
  '',
  '## Decisions',
  '',
  '- `{{decideCommand}} <id> <option>` records the answer to a {{requestWord}}. `{{madeByFlag}} NAME` names who gave it.',
  `- \`{{decideCommand}} ${decideWords.read} D-n\` shows the answer, who gave it, the date and the note.`,
  '- `{{requestCloseCommand}}` closes a {{requestWord}} with a decision in your own words.',
  '- To log a decision that no question asked for, run `{{requestLogCommand}}`. It adds one row with the next decision id.',
  `- \`${commandText(commandLines.workerRelay)} <{{worker}}> ${flagText(flags.decision)} D-n\` types a pointer to a closed {{requestWord}} in the pane of an idle {{worker}}.`,
  '',
  '## After an upgrade',
  '',
  '- After you update {{Program}}, run `{{workerWatchCommand}}` again.',
];
