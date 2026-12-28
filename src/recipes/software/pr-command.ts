import { usageError } from '../../cli/errors.js';
import { foundHomeOption } from '../../cli/home-option.js';
import type { Command } from '../../cli/table.js';
import { commands, commandText, flags, flagText } from '../../names.js';
import type { RecipeHost } from '../entry.js';
import { runPrMerge } from './pr-merge.js';
import { runWatch } from './pr-watch.js';
import { prCommands, prFlags, prMergeCommand, prWatchCommand, prWatchPoll, repoPlaceholder } from './words.js';

const SUBCOMMANDS = Object.values(prCommands).join(', ');
const WATCH_LINE = `${prWatchCommand} PR`;
const MERGE_LINE = `${prMergeCommand} PR`;
const PROJECT_AND_HOME = `[${flagText(flags.project)} ID] [${flagText(flags.home)} DIR]`;
const SUBCOMMAND_HINT = `Run "${WATCH_LINE}" or "${MERGE_LINE}".`;
const HELP_HINT = `Run "${commandText(commands.pr)} ${flagText(flags.help)}".`;

/** The `pr` row of the command table. */
export const prCommandFor = (host: RecipeHost): Command => ({
  name: commands.pr,
  summary:
    `Watch the checks of one pull request at one head: up to ${prWatchPoll.reads} reads, ${prWatchPoll.intervalMs / 1000} seconds apart. ` +
    'Exit 0 means every check passed. Merge shows the state of the pull request, merges it and records the merge.',
  usage: [
    `${WATCH_LINE} [${flagText(prFlags.head)} SHA] ${PROJECT_AND_HOME} [${flagText(prFlags.retry)}]`,
    `${MERGE_LINE} [${flagText(prFlags.wait)} [${flagText(prFlags.retry)}]] [${flagText(prFlags.repo)} ${repoPlaceholder}] ` +
      `[${flagText(prFlags.head)} SHA] ${PROJECT_AND_HOME} [${flagText(prFlags.admin)}] [${flagText(flags.json)}]`,
  ].join(`\n${' '.repeat('Usage: '.length)}`),
  positionals: true,
  options: {
    [flags.home]: foundHomeOption,
    [prFlags.head]: {
      type: 'string',
      placeholder: 'SHA',
      description: 'The head as 40 lowercase hex digits. Another head on GitHub stops the command. The default is the head of the first read.',
    },
    [prFlags.admin]: {
      type: 'boolean',
      description: 'With merge: ask GitHub to skip the branch rules.',
    },
    [prFlags.wait]: {
      type: 'boolean',
      description: `With merge: wait for the checks to pass. Run it in the background. It can take up to 4 hours with ${flagText(prFlags.retry)}.`,
    },
    [prFlags.retry]: {
      type: 'boolean',
      description: 'With watch or merge --wait: start a job again if it got no runner. GitHub also starts the jobs that depend on this job.',
    },
    [prFlags.repo]: {
      type: 'string',
      placeholder: repoPlaceholder,
      description: 'With merge: use this GitHub repo. If no project matches, use squash and do not record the merge.',
    },
    [flags.project]: {
      type: 'string',
      placeholder: 'ID',
      description: 'The project id. Give it if the config lists more than one project.',
    },
  },
  run: async (given, deps) => {
    const [subcommand, ...words] = given.positionals();
    if (subcommand === undefined) {
      return usageError(`${commandText(commands.pr)} needs a subcommand: ${SUBCOMMANDS}`, SUBCOMMAND_HINT);
    }
    switch (subcommand) {
      case prCommands.watch: {
        const unknown = [prFlags.admin, prFlags.wait, prFlags.repo].find((flag) => given.bool(flag) || given.string(flag) !== undefined);
        if (unknown !== undefined) return usageError(`Unknown option '${flagText(unknown)}'`, HELP_HINT);
        return runWatch(host, deps, words, given);
      }
      case prCommands.merge:
        if (given.bool(prFlags.retry) && !given.bool(prFlags.wait)) {
          return usageError(`Unknown option '${flagText(prFlags.retry)}' without '${flagText(prFlags.wait)}'.`, HELP_HINT);
        }
        return runPrMerge(host, deps, words, given);
      default:
        return usageError(`unknown subcommand ${JSON.stringify(subcommand)}. The subcommands are: ${SUBCOMMANDS}`, SUBCOMMAND_HINT);
    }
  },
});
