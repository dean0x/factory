import { parseArgs, type ParseArgsConfig } from 'node:util';
import { boardWorkItems } from '../board/work-items.js';
import { boardDecisionLog, boardRequests } from '../commands/board-open.js';
import { runBoard } from '../commands/board.js';
import { runDecideRead } from '../commands/decide-read.js';
import { runDecide } from '../commands/decide.js';
import { runDismiss } from '../commands/dismiss.js';
import { runDoctor } from '../commands/doctor.js';
import { runGuardList } from '../commands/guard-list.js';
import { runGuardConfirm, runGuardSet } from '../commands/guard-set.js';
import { runHook, startEvent } from '../hooks/hook.js';
import { runInit } from '../commands/init.js';
import { runItem } from '../commands/item.js';
import { runLayout } from '../commands/layout.js';
import { runLock } from '../commands/lock.js';
import { runReboot, runRestart, runShutdown } from '../commands/lifecycle.js';
import { runMachine } from '../commands/machine.js';
import { runNode } from '../commands/node.js';
import { runQueue } from '../commands/queue.js';
import { runEpic } from '../commands/epic.js';
import { runRefreshCommand } from '../commands/refresh.js';
import { runReport } from '../commands/report.js';
import { runRequest } from '../commands/request.js';
import { runSelf } from '../commands/self.js';
import { runStart } from '../commands/start.js';
import { runState } from '../commands/state.js';
import { runStatus } from '../commands/status.js';
import { runTrack } from '../commands/track.js';
import { runPacketApply } from '../commands/packet.js';
import { runUpgrade } from '../commands/upgrade.js';
import { runUsageRefresh } from '../commands/usage-refresh.js';
import { runUsage } from '../commands/usage.js';
import { runVersion } from '../commands/version.js';
import { runWorker } from '../commands/worker.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import {
  actionTreeWords,
  approvalOptions,
  assignmentSource,
  boardLimits,
  boardTextLimits,
  boardWords,
  commandLines,
  commands,
  packetApplyOf,
  packetCommands,
  commandText,
  decideWords,
  dirs,
  files,
  flags,
  flagShorts,
  flagText,
  guardCommands,
  guardListWords,
  guardSetWords,
  helpTopics,
  hookNames,
  itemCommands,
  keys,
  lockLine,
  lockWords,
  nodeCommands,
  places,
  program,
  epicLimits,
  queueCommands,
  queueLimits,
  relayedMarker,
  requestCommands,
  requestDeciders,
  requestGroups,
  requestKinds,
  requestRowKeys,
  requestWords,
  roles,
  schemaIds,
  summonLimits,
  trackCommands,
  trackLimits,
  typing,
  usageNames,
  values,
  workerCommands,
  workerHold,
} from '../names.js';
import { recipeIds, recipes, type RecipeRegistry } from '../recipes/index.js';
import { templateFiles } from '../templates/index.js';
import { FACTORY_BUILD, FACTORY_VERSION } from '../version.js';
import { usageCallOf } from '../workers/usage.js';
import { safetyRefusal, usageError, type CliResult } from './errors.js';
import { foundHomeOption } from './home-option.js';
import type { CommandOutput } from './output.js';
import { recipeHostFor } from './recipe-host.js';

export interface FlagOption {
  readonly type: 'string' | 'boolean';
  readonly multiple?: boolean;
  readonly short?: string;
  readonly placeholder?: string;
  readonly description: string;
}

/** The flags that a person gave on the command line. */
export interface Given {
  string(name: string): string | undefined;
  strings(name: string): readonly string[];
  bool(name: string): boolean;
  /** The words that are not flags, in order. Only a command with `positionals` gets any. */
  positionals(): readonly string[];
  /** The words after the double dash, in order. Every one is a word of the child, also a word that looks like a flag. */
  afterTerminator(): readonly string[];
}

export interface Command {
  readonly name: string;
  readonly summary: string;
  /** One line, or several lines for a command with subcommands. */
  readonly usage: string;
  readonly options: Readonly<Record<string, FlagOption>>;
  /** True when the command takes words that are not flags, for example a subcommand and its argument. */
  readonly positionals?: boolean;
  /**
   * `required` marks a command that runs a child command line after a double dash. The words after the double dash all
   * go to `afterTerminator`. At most one word comes before it, the subcommand. The help flag stands alone, with no double dash.
   */
  readonly terminator?: 'required';
  /**
   * For a command whose exit codes overlap with the codes of its child: the message of a usage error of the line, as the command
   * prints it. The command marks its own error lines, so a person can tell them from the output of the child.
   */
  readonly usageMessage?: (message: string) => string;
  run(given: Given, deps: Deps): Promise<CliResult<CommandOutput>>;
}

const meterOptions = (prefix = '') => ({
  [flags.tokenmeter]: { type: 'string', placeholder: 'PROGRAM', description: `${prefix}${usageNames.program} or an absolute program path.` },
  [flags.usageDataDir]: { type: 'string', placeholder: 'DIR', description: `${prefix}An absolute usage data folder path.` },
} as const);

const meterTarget = (given: Given) => ({
  tokenmeter: given.string(flags.tokenmeter), usageDataDir: given.string(flags.usageDataDir),
});

export const globalOptions: Readonly<Record<string, FlagOption>> = {
  [flags.json]: { type: 'boolean', description: 'Print one JSON document.' },
  [flags.quiet]: { type: 'boolean', description: 'Print only warnings and failures.' },
  [flags.noColor]: { type: 'boolean', description: 'Do not use color.' },
  [flags.help]: { type: 'boolean', short: flagShorts.help, description: 'Show help.' },
};

/**
 * The hook that Claude Code runs. `runCli` routes it before the flags are read, and prints its output itself: the
 * `SessionStart` of a worker gives the role text as one JSON object, or the refusal text when a check of the text fails or the input cannot be used. Every
 * other event, and every session of the coordinator, prints nothing, and the word `statusline` prints the status line (see
 * `runStatusline`). The table holds it for the help.
 */
export const hookCommandFor = (registry: RecipeRegistry): Command => ({
  name: commands.hook,
  summary: `Record when a ${places.session} was last seen. At the ${startEvent} of a ${roles.worker} ${places.session}, give it its role text after the checks of the text. Claude Code runs it, not a person.`,
  usage: `${commandText(commands.hook)} ${[...hookNames.events, hookNames.statusline].join('|')}`,
  options: {},
  positionals: true,
  run: async (given, deps) => {
    const done = await runHook(deps, given.positionals(), registry);
    return done.ok ? ok({ lines: [], json: { schema: schemaIds.hook }, warnings: [], failed: false }) : done;
  },
});

/**
 * What the record checks of the registry add to the help of `item`: a part of the summary for each check, and the help of the
 * reference flag. The words come from the recipes. A registry with no record check says so.
 */
const recordHelpOf = (registry: RecipeRegistry): { readonly summary: string; readonly ref: string } => {
  const checks = registry.flatMap((entry) => (entry.recordCheck === undefined ? [] : [{ id: entry.id, check: entry.recordCheck }]));
  const unassign = `take the ${roles.worker} off an item`;
  const records = checks.map(({ check }) => check.summary);
  const own = checks.map(({ id, check }) => `In the ${id} ${roles.recipe}: ${check.refHelp}`);
  return {
    summary: `Add, change, move, rank, close and list the items of the board, link a file to an item, add a note to an item, ${records.length === 0 ? '' : `${records.join(', ')}, `}and ${unassign}.`,
    ref:
      `With ${itemCommands.record}: the reference that the check of the ${roles.recipe} reads. ` +
      (own.length === 0 ? `No ${roles.recipe} of this package has a check.` : own.join(' ')),
  };
};

/** The commands of the core. The registry sets the recipes that `init` accepts, and every command that reads a config gets it. */
const coreCommandsFor = (registry: RecipeRegistry): readonly Command[] => [
  {
    name: commands.init,
    summary: `Create a ${roles.node} in a folder.`,
    usage:
      `${commandText(commands.init)} [${flagText(flags.home)} DIR] [${flagText(flags.yes)}] ` +
      `[${flagText(flags.name)} ID] [${flagText(flags.ownerName)} NAME] [${flagText(flags.ownerGithub)} LOGIN] ` +
      `[${flagText(flags.project)} PATH|URL]... [${flagText(flags.layer)} N] [${flagText(flags.recipe)} ID] ` +
      `[${flagText(flags.approval)} POINT=${values.approvalModes.join('|')}]...`,
    options: {
      [flags.home]: {
        type: 'string',
        placeholder: 'DIR',
        description:
          `The ${places.folder}. Default: in a git work tree, a folder beside it; in a folder that holds git repos, ` +
          'a folder inside it; in both cases after you confirm. Else the current folder.',
      },
      [flags.yes]: {
        type: 'boolean',
        description:
          `Use the proposed ${places.folder}. Ask no question. Every approval point is ${values.approvalModes[0]}. ` +
          `Agree to the change of the Claude Code settings of the ${roles.coordinator} (the hook and the status line). ` +
          `With no terminal window and no ${flagText(flags.yes)}, the command stops before it writes a file. ` +
          `Inside a ${places.session}, the flag gives no consent for these settings.`,
      },
      [flags.name]: {
        type: 'string',
        placeholder: 'ID',
        description: `The id of the ${roles.node}. Default: the folder name.`,
      },
      [flags.ownerName]: {
        type: 'string',
        placeholder: 'NAME',
        description: `The display name of the ${roles.owner}. Default: git config user.name.`,
      },
      [flags.ownerGithub]: {
        type: 'string',
        placeholder: 'LOGIN',
        description: `The GitHub login of the ${roles.owner}. Default: the login of gh.`,
      },
      [flags.project]: {
        type: 'string',
        multiple: true,
        placeholder: 'PATH|URL',
        description:
          `A git work tree to clone into the ${places.folder}, or the URL of a repo to clone into it ` +
          '(https://, ssh:// or user@host:path). Repeat the flag for more projects.',
      },
      [flags.layer]: {
        type: 'string',
        placeholder: 'N',
        description: `The layer of the ${roles.node}, from 1 to 16. Layer 1 manages ${roles.worker}s. Default: 1.`,
      },
      [flags.recipe]: {
        type: 'string',
        placeholder: 'ID',
        description:
          `The ${roles.recipe} for the kind of work. One of: ${recipeIds(registry).join(', ')}. ` +
          `Default: ${registry[0].id}.`,
      },
      [flags.approval]: {
        type: 'string',
        multiple: true,
        placeholder: 'POINT=MODE',
        description:
          `The mode of one approval point of the ${roles.recipe}: ${values.approvalModes.join(' or ')}. ` +
          `Default: ${values.approvalModes[0]}. In a terminal window, ${commands.init} asks for each point that no flag names. ` +
          `Repeat the flag for more points. ${values.approvalModes[1]} needs a terminal window outside a ${places.session}, and no ${flagText(flags.yes)}.`,
      },
    },
    run: (given, deps) =>
      runInit(
        deps,
        {
          home: given.string(flags.home),
          name: given.string(flags.name),
          ownerName: given.string(flags.ownerName),
          ownerGithub: given.string(flags.ownerGithub),
          projects: given.strings(flags.project),
          yes: given.bool(flags.yes),
          recipe: given.string(flags.recipe),
          layer: given.string(flags.layer),
          approval: given.strings(flags.approval),
          json: given.bool(flags.json),
        },
        registry,
      ),
  },
  {
    name: commands.start,
    summary: `Start the session of the ${roles.node} in tmux, or attach to it.`,
    usage: `${commandText(commands.start)} [${flagText(flags.home)} DIR] [${flagText(flags.dryRun)}] [${flagText(flags.yes)}]`,
    options: {
      [flags.home]: foundHomeOption,
      [flags.dryRun]: {
        type: 'boolean',
        description: 'Show the tmux calls and the launch. Start no session and change no file.',
      },
      [flags.yes]: {
        type: 'boolean',
        description:
          `Agree to the change of the Claude Code settings of the ${roles.coordinator} (the hook and the status line), with no question. ` +
          `Not allowed inside a ${places.session}.`,
      },
    },
    run: (given, deps) =>
      runStart(deps, {
        home: given.string(flags.home), dryRun: given.bool(flags.dryRun), yes: given.bool(flags.yes), json: given.bool(flags.json),
      }, registry),
  },
  {
    name: commands.shutdown,
    summary: `Stop the ${roles.worker}s and end the tmux session of the ${roles.node}. Nothing else stops.`,
    usage: `${commandText(commands.shutdown)} [${flagText(flags.home)} DIR]`,
    options: { [flags.home]: foundHomeOption },
    run: (given, deps) => runShutdown(deps, { home: given.string(flags.home) }, registry),
  },
  {
    name: commands.restart,
    summary: `Stop one ${roles.worker} and start it again with its session id. The other ${roles.worker}s keep their panes.`,
    usage: `${commandText(commands.restart)} ID [${flagText(flags.home)} DIR]`,
    positionals: true,
    options: { [flags.home]: foundHomeOption },
    run: (given, deps) => runRestart(deps, { home: given.string(flags.home), words: given.positionals() }, registry),
  },
  {
    name: commands.reboot,
    summary:
      `Stop every ${roles.worker} and start each one again with its session id. ` +
      `Outside the ${places.session}, the tmux session of the ${roles.node} ends and starts again too.`,
    usage: `${commandText(commands.reboot)} [${flagText(flags.home)} DIR]`,
    options: { [flags.home]: foundHomeOption },
    run: (given, deps) => runReboot(deps, { home: given.string(flags.home) }, registry),
  },
  {
    name: commands.refresh,
    summary: `Restart the live ${roles.worker}s, then the ${roles.coordinator}, at their idle prompts.`,
    usage: [
      `${commandText(commands.refresh)} [${flagText(flags.home)} DIR] [${flagText(flags.dryRun)} | ${flagText(flags.result)} | ${flagText(flags.cancel)}]`,
      `${commandText(commands.refresh)} ${flagText(flags.runner)} TOKEN ${flagText(flags.home)} DIR`,
    ].join('\n       '),
    options: {
      [flags.home]: foundHomeOption,
      [flags.dryRun]: { type: 'boolean', description: 'Show the restart plan. Change nothing.' },
      [flags.result]: { type: 'boolean', description: 'Show the result of the last refresh run.' },
      [flags.cancel]: { type: 'boolean', description: `Cancel the run before the ${roles.coordinator} act.` },
      [flags.runner]: { type: 'string', placeholder: 'TOKEN', description: 'Internal form. Claim the one-use token.' },
    },
    run: (given, deps) => runRefreshCommand(deps, {
      home: given.string(flags.home), dryRun: given.bool(flags.dryRun),
      result: given.bool(flags.result), cancel: given.bool(flags.cancel), runner: given.string(flags.runner),
    }, registry),
  },
  {
    name: commands.status,
    summary: `Show each ${roles.worker} with its state, its work item and its idle state. Or show token use and limits.`,
    usage: [
      `${commandText(commands.status)} [${flagText(flags.home)} DIR]`,
      `${commandText(commands.status)} ${flagText(flags.usage)} [${flagText(flags.tokenmeter)} PROGRAM] [${flagText(flags.usageDataDir)} DIR]`,
    ].join('\n       '),
    options: {
      [flags.home]: foundHomeOption,
      [flags.usage]: { type: 'boolean', description: `Show token use and limits. Do not use with ${flagText(flags.home)} DIR.` },
      [flags.tokenmeter]: { type: 'string', placeholder: 'PROGRAM', description: `With ${flagText(flags.usage)}: ${usageNames.program} or an absolute program path.` },
      [flags.usageDataDir]: { type: 'string', placeholder: 'DIR', description: `With ${flagText(flags.usage)}: an absolute usage data folder path.` },
    },
    run: async (given, deps) => {
      const home = given.string(flags.home);
      const meter = given.string(flags.tokenmeter);
      const dataDir = given.string(flags.usageDataDir);
      const usageCommand = `${commandText(commands.status)} ${flagText(flags.usage)}`;
      if (given.bool(flags.usage)) {
        if (home !== undefined) return usageError(usageNames.invalidOption, `Run "${usageCommand}" without ${flagText(flags.home)}.`);
        const call = usageCallOf(meter, dataDir);
        return call.ok ? runUsage(deps, call.value) : call;
      }
      if (meter !== undefined) return usageError(usageNames.invalidOption, `Run "${usageCommand} ${flagText(flags.tokenmeter)} PROGRAM".`);
      if (dataDir !== undefined) return usageError(usageNames.invalidOption, `Run "${usageCommand} ${flagText(flags.usageDataDir)} DIR".`);
      return runStatus(deps, { home }, registry, boardWorkItems(registry));
    },
  },
  {
    name: commands.usage,
    summary: `Sync the tasks of this ${roles.node} with ${usageNames.program}. Collect usage if it is due.`,
    usage: `${commandText(commandLines.usageRefresh)} [${flagText(flags.home)} DIR] ` +
      `[${flagText(flags.tokenmeter)} PROGRAM] [${flagText(flags.usageDataDir)} DIR]`,
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      ...meterOptions(),
    },
    run: (given, deps) => {
      const words = given.positionals();
      if (words.length !== 1 || words[0] !== commands.refresh) {
        return Promise.resolve(usageError(`Use ${commandText(commandLines.usageRefresh)}.`));
      }
      return runUsageRefresh(deps, {
        home: given.string(flags.home), ...meterTarget(given),
      }, registry);
    },
  },
  {
    name: commands.report,
    summary:
      `Show the report of the ${roles.node}: its ${roles.worker}s, its board counts, its ${requestWords.requests} and its children. ` +
      `It writes the report file that the parent ${roles.node} reads.`,
    usage: `${commandText(commands.report)} [${flagText(flags.home)} DIR] [${flagText(flags.since)} CURSOR]`,
    options: {
      [flags.home]: foundHomeOption,
      [flags.since]: {
        type: 'string',
        placeholder: 'CURSOR',
        description: 'Show the events after CURSOR. Not available yet: the command exits 2.',
      },
    },
    run: (given, deps) =>
      runReport(deps, { home: given.string(flags.home), since: given.string(flags.since) }, registry, boardWorkItems(registry)),
  },
  {
    name: commands.dismiss,
    summary:
      `End a ${roles.worker} and free its work copy, when its work is pushed. It changes nothing until ${flagText(flags.yes)}. ` +
      `With ${flagText(flags.idle)}, list the idle ${roles.worker}s and pick which to dismiss. ` +
      `With ${flagText(flags.closed)}, the ${roles.coordinator} frees a finished ${roles.worker} in its ${places.session}.`,
    usage: [
      `${commandText(commands.dismiss)} ID [${flagText(flags.home)} DIR] [${flagText(flags.yes)}]`,
      `${commandText(commands.dismiss)} ID ${flagText(flags.closed)} [${flagText(flags.home)} DIR]`,
      `${commandText(commands.dismiss)} ID ${flagText(flags.closed)} ${flagText(flags.askOwner)} [${flagText(flags.home)} DIR]`,
      `${commandText(commands.dismiss)} ${flagText(flags.idle)} [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.idle]: {
        type: 'boolean',
        description: `List the idle ${roles.worker}s, and let you pick in a terminal window. The pick step stops inside a ${places.session}.`,
      },
      [flags.yes]: {
        type: 'boolean',
        description: `Free the ${roles.worker}: end its pane, remove its work copy, and delete its record. Not allowed inside a ${places.session}.`,
      },
      [flags.closed]: {
        type: 'boolean',
        description:
          `Free the ${roles.worker} in the pane of the ${roles.coordinator}, only when an item of the ${roles.worker} is closed, no other item names it, ` +
          `its branch is pushed and its work copy is clean. It logs one decision first. Every other case is a step of the ${roles.owner}.`,
      },
      [flags.askOwner]: {
        type: 'boolean',
        description: `With ${flagText(flags.closed)}: check the ${roles.worker} and open a ${requestWords.request} for the ${roles.owner}. Free nothing.`,
      },
    },
    run: (given, deps) =>
      runDismiss(
        deps,
        {
          home: given.string(flags.home),
          words: given.positionals(),
          idle: given.bool(flags.idle),
          yes: given.bool(flags.yes),
          closed: given.bool(flags.closed),
          askOwner: given.bool(flags.askOwner),
        },
        registry,
        boardDecisionLog,
        boardWorkItems(registry),
        boardRequests,
      ),
  },
  {
    name: commands.node,
    summary: `Show or change the children of the ${roles.node}, show the tree below them, or send a task to a child.`,
    usage: [
      `${commandText(commands.node)} ${nodeCommands.children} [${flagText(flags.home)} DIR]`,
      `${commandText(commands.node)} ${nodeCommands.tree} [${flagText(flags.home)} DIR]`,
      `${commandText(commands.node)} ${nodeCommands.addChild} PATH [${flagText(flags.home)} DIR]`,
      `${commandText(commands.node)} ${nodeCommands.removeChild} ID [${flagText(flags.home)} DIR]`,
      `${commandText(commands.node)} ${nodeCommands.send} ID ${flagText(flags.file)} FILE [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.file]: {
        type: 'string',
        placeholder: 'FILE',
        description:
          `With ${nodeCommands.send}: write the text of FILE as a new file in the inbox folder of the child. ` +
          `FILE is in ${assignmentSource.ordersShown} of the ${places.folder}, or in the git work tree of the working folder. ` +
          `The new file carries no authority of the ${roles.owner}.`,
      },
    },
    run: (given, deps) =>
      runNode(deps, { home: given.string(flags.home), words: given.positionals(), file: given.string(flags.file) }, registry),
  },
  {
    name: commands.guard,
    summary: `${guardSetWords.commandSummary} ${guardListWords.scopeHelp} ${guardSetWords.listFlagsHelp}`,
    usage: [
      `${commandText(commandLines.guardList)} [${flagText(flags.all)}] [${flagText(flags.family)} NAME] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.guardSet)} ID on|off [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.guardSet)} ${flagText(flags.all)} on|off [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.guardConfirm)} [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.all]: { type: 'boolean', description: guardSetWords.allHelp },
      [flags.family]: { type: 'string', placeholder: 'NAME', description: guardListWords.familyHelp },
    },
    run: (given, deps) => {
      const words = given.positionals();
      const options = { home: given.string(flags.home), words: words.slice(1), all: given.bool(flags.all), json: given.bool(flags.json), family: given.string(flags.family) };
      if (words[0] === guardCommands.set) return runGuardSet(deps, options, registry);
      if (words[0] === guardCommands.confirm) return runGuardConfirm(deps, options, registry);
      if (words.length !== 1 || words[0] !== guardCommands.list) {
        return Promise.resolve(usageError(guardListWords.argumentsError));
      }
      return runGuardList(deps, { home: given.string(flags.home), all: given.bool(flags.all), family: given.string(flags.family) }, registry);
    },
  },
  {
    name: commands.worker,
    summary: `Make, run, reset, watch and mark the ${roles.worker}s of the ${roles.node}. Relay recorded decisions to them.`,
    usage: [
      `${commandText(commandLines.workerNew)} ID ${flagText(flags.project)} PROJECT [${flagText(flags.assignment)} FILE] [${flagText(flags.home)} DIR] [${flagText(flags.yes)}]`,
      `${commandText(commandLines.workerList)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerStop)} ID [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerResume)} ID [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerSummon)} ID [${flagText(flags.for)} TIME] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerReset)} ID ${flagText(flags.clear)}|${flagText(flags.compact)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerRelay)} ID ${flagText(flags.decision)} D-n [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerWatch)} [ID]... [${flagText(flags.ready)} ID]... [${flagText(flags.since)} TIME] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.workerMark)} ID ${[...Object.values(workerHold.words), workerHold.none].join('|')} [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      ...meterOptions(`With ${workerCommands.new} and ${workerCommands.stop}: `),
      [flags.project]: {
        type: 'string',
        placeholder: 'PROJECT',
        description: `The id of the project that the ${roles.worker} works on. The ${roles.node} lists it in its config.`,
      },
      [flags.assignment]: {
        type: 'string',
        placeholder: 'FILE',
        description:
          `With ${workerCommands.new}: copy the text of FILE into the inbox folder of the new ${roles.worker}, as its assignment. ` +
          `FILE is in ${assignmentSource.ordersShown} of the ${places.folder}, or in the git work tree of the working folder. ` +
          `A relative path that starts with ${assignmentSource.ordersShown} and has no ".." part names that folder of the ${places.folder}, from any folder. ` +
          `It is a plain text file of at most 1 MiB, and no other part of its path starts with a dot.`,
      },
      [flags.ready]: {
        type: 'string',
        multiple: true,
        placeholder: 'ID',
        description:
          `With ${workerCommands.watch}: also watch this ${roles.worker}, which waits for an answer of the ${roles.owner}, for example at a dialog. ` +
          `The watch reports it when it is ready: at its prompt or busy. Repeat the flag for more ${roles.worker}s.`,
      },
      [flags.since]: {
        type: 'string',
        placeholder: 'TIME',
        description:
          `With ${workerCommands.watch}: also report a finish of a ${roles.worker} that came after TIME, even when it came before the first check. ` +
          `TIME is an ISO time in UTC that ends with Z, the time at the end of each line that ${workerCommands.watch} printed on its last run.`,
      },
      [flags.for]: {
        type: 'string',
        placeholder: 'TIME',
        description:
          `How long the slot shows the ${roles.worker} before it shows the board again: <n>m or <n>h, from ${summonLimits.minMinutes}m to ` +
          `${summonLimits.maxMinutes / 60}h. Default: ${summonLimits.defaultFor}.`,
      },
      [flags.yes]: {
        type: 'boolean',
        description:
          `Agree to the change of the Claude Code settings of the work copy (the hook and the status line), with no question. ` +
          `Not allowed inside a ${places.session}, unless the work copy has no settings file.`,
      },
      [flags.clear]: {
        type: 'boolean',
        description:
          `With ${workerCommands.reset}: clear the session of the ${roles.worker} (types ${typing.lines.clear} in its pane). ` +
          `The ${roles.worker} starts a new session.`,
      },
      [flags.compact]: {
        type: 'boolean',
        description:
          `With ${workerCommands.reset}: compact the session of the ${roles.worker} (types ${typing.lines.compact} in its pane). ` +
          `The session continues with a short summary.`,
      },
      [flags.decision]: {
        type: 'string',
        placeholder: 'D-n',
        description: `With ${workerCommands.relay}: relay a recorded decision of the ${roles.owner}.`,
      },
    },
    run: (given, deps) =>
      runWorker(
        deps,
        {
          ...meterTarget(given),
          home: given.string(flags.home),
          words: given.positionals(),
          project: given.string(flags.project),
          yes: given.bool(flags.yes),
          duration: given.string(flags.for),
          clear: given.bool(flags.clear),
          compact: given.bool(flags.compact),
          assignment: given.string(flags.assignment),
          ready: given.strings(flags.ready),
          since: given.string(flags.since),
          decision: given.string(flags.decision),
        },
        registry,
      ),
  },
  {
    name: commands.self,
    summary:
      `Queue ${typing.lines.compact} in the pane of the ${roles.coordinator}. Only the ${roles.coordinator} runs it, ` +
      `from inside its own pane, after it wrote its resume notes.`,
    usage: `${commandText(commandLines.selfReset)} [${flagText(flags.home)} DIR]`,
    positionals: true,
    options: { [flags.home]: foundHomeOption },
    run: (given, deps) => runSelf(deps, { home: given.string(flags.home), words: given.positionals() }, registry),
  },
  {
    name: commands.layout,
    summary: `Make the windows of the tmux session of the ${roles.node} again, and show the board in the slot.`,
    usage: `${commandText(commands.layout)} [${flagText(flags.home)} DIR]`,
    options: { [flags.home]: foundHomeOption },
    run: (given, deps) => runLayout(deps, { home: given.string(flags.home) }, registry),
  },
  {
    name: commands.doctor,
    summary: `Check the ${roles.node}, its config and its state.`,
    usage: `${commandText(commands.doctor)} [${flagText(flags.home)} DIR] [${flagText(flags.tree)}]`,
    options: {
      [flags.home]: foundHomeOption,
      [flags.tree]: { type: 'boolean', description: actionTreeWords.doctorHelp },
    },
    run: (given, deps) => runDoctor(deps, { home: given.string(flags.home), tree: given.bool(flags.tree) }, registry),
  },
  {
    name: commands.machine,
    summary: 'Check the memory, the disk and the processors against the limits.',
    usage: `${commandText(commands.machine)} [${flagText(flags.home)} DIR]`,
    options: { [flags.home]: foundHomeOption },
    run: (given, deps) => runMachine(deps, { home: given.string(flags.home) }, registry),
  },
  {
    name: commands.board,
    summary: boardWords.summary,
    usage: `${commandText(commands.board)} [${flagText(flags.home)} DIR] [${flagText(flags.width)} N] ` +
      `[${flagText(flags.tokenmeter)} PROGRAM] [${flagText(flags.usageDataDir)} DIR]`,
    options: {
      [flags.home]: foundHomeOption,
      [flags.width]: { type: 'string', placeholder: 'N', description: boardWords.widthDescription },
      ...meterOptions(),
    },
    run: (given, deps) => runBoard(deps, {
      home: given.string(flags.home), width: given.string(flags.width), json: given.bool(flags.json),
      ...meterTarget(given),
    }, registry, boardWorkItems(registry)),
  },
  {
    name: commands.upgrade,
    summary: `Migrate the config and the state, and refresh the managed blocks.`,
    usage:
      `${commandText(commands.upgrade)} [${flagText(flags.home)} DIR] [${flagText(flags.dryRun)}] ` +
      `[${flagText(flags.tree)} | ${flagText(flags.overwrite)} NAME...] [${flagText(flags.yes)}]`,
    options: {
      [flags.home]: foundHomeOption,
      [flags.dryRun]: { type: 'boolean', description: 'Show what would change. Change no file.' },
      [flags.tree]: { type: 'boolean', description: actionTreeWords.upgradeHelp },
      [flags.overwrite]: {
        type: 'string',
        multiple: true,
        placeholder: 'NAME',
        description:
          'Replace the managed block or template file NAME, with or without edits. Create it if it is absent. ' +
          `Files: ${templateFiles.map(({ name, path }) => `${name} (${dirs.state}/${path})`).join(', ')}. ` +
          'Repeat the flag for more names.',
      },
      [flags.yes]: {
        type: 'boolean',
        description:
          `Agree with no question to two changes: the registration of a ${places.folder} that the ${places.list} does not list ` +
          `(needs ${flagText(flags.home)} DIR and a ${files.config} with schema 1), and the new hook events in the Claude Code settings ` +
          `of the work copies and of the ${roles.coordinator}. With ${flagText(flags.tree)}, agree only to the settings changes. ` +
          `Not allowed inside a ${places.session}.`,
      },
    },
    run: (given, deps) =>
      runUpgrade(
        deps,
        {
          home: given.string(flags.home),
          dryRun: given.bool(flags.dryRun),
          tree: given.bool(flags.tree),
          overwrite: given.strings(flags.overwrite),
          yes: given.bool(flags.yes),
        },
        registry,
      ),
  },
  {
    name: commands.packet,
    summary: 'Review and apply the draft of a packet.',
    usage: `${commandText(packetApplyOf('<block>'))} [${flagText(flags.home)} DIR] [${flagText(flags.dryRun)}]`,
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.dryRun]: { type: 'boolean', description: 'Show what would change. Change no file.' },
    },
    run: async (given, deps) => {
      const [action, block, extra] = given.positionals();
      if (action !== packetCommands.apply || block === undefined || extra !== undefined) {
        return usageError(`expected ${commandText(packetApplyOf('<block>'))}`);
      }
      return runPacketApply(deps, { block, home: given.string(flags.home), dryRun: given.bool(flags.dryRun), json: given.bool(flags.json) }, registry);
    },
  },
  {
    name: commands.item,
    summary: recordHelpOf(registry).summary,
    usage: [
      `${commandText(commandLines.itemAdd)} ${flagText(flags.title)} TEXT [${flagText(flags.id)} ID] [${flagText(flags.state)} STATE] [${flagText(flags.text)} TEXT] [${flagText(flags.track)} ID] [${flagText(flags.epic)} TEXT] [${flagText(flags.parent)} ID] [${flagText(flags.issue)} "REF"]... [${flagText(flags.field)} NAME=VALUE]... [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemUpdate)} ID [${flagText(flags.state)} STATE] [${flagText(flags.stage)} STAGE] [${flagText(flags.clear)} NAME]... [${flagText(flags.title)} TEXT] [${flagText(flags.text)} TEXT] [${flagText(flags.track)} ID] [${flagText(flags.epic)} TEXT] [${flagText(flags.parent)} ID] [${flagText(flags.issue)} "REF"]... [${flagText(flags.removeIssue)} "REF"]... [${flagText(flags.field)} NAME=VALUE]... [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemMove)} ID ${flagText(flags.state)} STATE|${flagText(flags.stage)} STAGE [${flagText(flags.home)} DIR]`,
      ...registry.flatMap(({ board }) => board.ownerGate === undefined ? [] : [
        `${commandText(commandLines.itemMove)} ID ${flagText(flags.stage)} ${board.ownerGate.next} ${flagText(flags.since)} STAMP [${flagText(flags.home)} DIR]`,
      ]),
      `${commandText(commandLines.itemClose)} ID [${flagText(flags.reason)} TEXT] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemClose)} ID [${flagText(flags.reason)} TEXT] [${flagText(flags.result)} KIND] [${flagText(flags.ref)} REF] [${flagText(flags.resultVersion)} V] [${flagText(flags.at)} TIME] [${flagText(flags.text)} TEXT] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemList)} [${flagText(flags.all)}] [${flagText(flags.track)} ID] [${flagText(flags.epic)} TEXT] [${flagText(flags.parent)} ID] [${flagText(flags.follow)}] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemRecord)} ID ${flagText(flags.ref)} REF [${flagText(flags.project)} PROJECT] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemUnassign)} ID [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemDoc)} ID PATH|NAME:PATH|https://... [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemDoc)} ID TEXT ${flagText(flags.remove)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemNote)} ID TEXT [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.itemRank)} ID ${flagText(flags.after)} ID|${flagText(flags.first)}|${flagText(flags.last)} [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      ...meterOptions(`With ${[itemCommands.add, itemCommands.update, itemCommands.move, itemCommands.record, itemCommands.unassign, itemCommands.close].join(', ')}: `),
      [flags.title]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `With ${itemCommands.add} and ${itemCommands.update}: the title of the item. One line of at most ${boardTextLimits.maxTitleChars} characters.`,
      },
      [flags.text]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `With ${itemCommands.add} and ${itemCommands.update}: the text of the item. One line of at most ${boardTextLimits.maxTextChars} characters. With ${itemCommands.close}: the text of the result.`,
      },
      [flags.reason]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `With ${itemCommands.close}: one line of at most ${boardTextLimits.maxNoteChars} characters. The board also stores it as a note.`,
      },
      [flags.track]: {
        type: 'string',
        placeholder: 'ID',
        description:
          `With ${itemCommands.add} and ${itemCommands.update}: the id of the track of the item. With ${itemCommands.list}: show the items of this track only. ` +
          `${commandText(commandLines.trackList)} shows the ids.`,
      },
      [flags.epic]: {
        type: 'string',
        placeholder: 'TEXT',
        description:
          `With ${itemCommands.add} and ${itemCommands.update}: the epic of the item. Use an id from ${commandText(commandLines.epicList)} when the board has epic records. ` +
          `With no epic records, use one line of at most ${boardTextLimits.maxEpicChars} characters. With ${itemCommands.list}: show items with this exact epic value.`,
      },
      [flags.id]: {
        type: 'string',
        placeholder: 'ID',
        description: `With ${itemCommands.add}: choose an ID from B-1 to B-999999 with no leading zero. Its number must exceed every item number.`,
      },
      [flags.clear]: {
        type: 'string',
        multiple: true,
        placeholder: 'NAME',
        description: `With ${itemCommands.update}: remove an epic, a track or an optional item field. Repeat for more fields.`,
      },
      [flags.parent]: {
        type: 'string',
        placeholder: 'ID',
        description: `With ${itemCommands.add} and ${itemCommands.update}: set the declared parent field to another item id. With ${itemCommands.list}: show direct sub-items of this item.`,
      },
      [flags.issue]: {
        type: 'string',
        multiple: true,
        placeholder: 'REF',
        description: `With ${itemCommands.add} and ${itemCommands.update}: add an issue. Quote the reference: ${flagText(flags.issue)} "#12". Repeat for more issues.`,
      },
      [flags.remove]: {
        type: 'boolean',
        description: `With ${itemCommands.doc}: remove the doc with this exact text.`,
      },

      [flags.removeIssue]: {
        type: 'string',
        multiple: true,
        placeholder: 'REF',
        description: `With ${itemCommands.update}: remove an issue. Repeat for more issues.`,
      },
      [flags.field]: {
        type: 'string',
        multiple: true,
        placeholder: 'NAME=VALUE',
        description:
          `With ${itemCommands.add} and ${itemCommands.update}: set a field of the ${roles.owner} on the item. The setup declares the fields and their values. ` +
          `Repeat the flag for more fields. The ${roles.worker} field of an item that names a ${roles.worker} changes only through ${itemCommands.unassign}.`,
      },
      [flags.ref]: {
        type: 'string',
        placeholder: 'REF',
        description: `${recordHelpOf(registry).ref} With ${itemCommands.close}: the reference of the result.`,
      },
      [flags.result]: {
        type: 'string',
        placeholder: 'KIND',
        description: `With ${itemCommands.close}: the kind of result. The first result needs a kind.`,
      },
      [flags.resultVersion]: {
        type: 'string',
        placeholder: 'V',
        description: `With ${itemCommands.close}: the version of the result.`,
      },
      [flags.at]: {
        type: 'string',
        placeholder: 'TIME',
        description: `With ${itemCommands.close}: the time of the result in UTC with Z.`,
      },

      [flags.project]: {
        type: 'string',
        placeholder: 'PROJECT',
        description:
          `With ${itemCommands.record}: the id of the project of the work. The item must name a ${roles.worker} with a record, which gives the project, ` +
          'or this flag names it. With both, they must be the same project.',
      },
      [flags.state]: {
        type: 'string',
        placeholder: 'STATE',
        description: `With ${itemCommands.add}, ${itemCommands.update} and ${itemCommands.move}: set the state of the item. The setup declares the states.`,
      },
      [flags.stage]: {
        type: 'string',
        placeholder: 'STAGE',
        description:
          `With ${itemCommands.move} and ${itemCommands.update}: set the stage of the item. The ${roles.recipe} lists the stages. ` +
          `A stage that only a flow sets is refused. Use ${itemCommands.move} for the ${roles.owner} gate move.`,
      },
      [flags.since]: {
        type: 'string',
        placeholder: 'STAMP',
        description:
          `With ${itemCommands.move}: the exact stored stage time for the ${roles.owner} gate move. ` +
          `Run outside a ${places.session}. This relays an ${roles.owner} move and does not prove it.`,
      },
      [flags.after]: {
        type: 'string',
        placeholder: 'ID',
        description:
          `With ${itemCommands.rank}: put the item directly after this item in the board order. ` +
          'The order is one list for each board. The target can be an open item of any state.',
      },
      [flags.first]: {
        type: 'boolean',
        description: `With ${itemCommands.rank}: put the item at the start of the board order.`,
      },
      [flags.last]: {
        type: 'boolean',
        description: `With ${itemCommands.rank}: put the item at the end of the board order.`,
      },
      [flags.all]: {
        type: 'boolean',
        description: `With ${itemCommands.list}: show the closed items too.`,
      },
      [flags.follow]: {
        type: 'boolean',
        description: `With ${itemCommands.list}: draw the list again at each change of the board, until the terminal goes.`,
      },
    },
    run: (given, deps) =>
      runItem(
        deps,
        {
          ...meterTarget(given),
          home: given.string(flags.home),
          words: given.positionals(),
          title: given.string(flags.title),
          id: given.string(flags.id),
          text: given.string(flags.text),
          track: given.string(flags.track),
          epic: given.string(flags.epic),
          parent: given.string(flags.parent),
          clear: given.strings(flags.clear),
          issues: given.strings(flags.issue),
          removeIssues: given.strings(flags.removeIssue),
          remove: given.bool(flags.remove),

          fields: given.strings(flags.field),
          state: given.string(flags.state),
          stage: given.string(flags.stage),
          since: given.string(flags.since),
          all: given.bool(flags.all),
          follow: given.bool(flags.follow),
          ref: given.string(flags.ref),
          result: given.string(flags.result),
          resultVersion: given.string(flags.resultVersion),
          at: given.string(flags.at),
          project: given.string(flags.project),
          reason: given.string(flags.reason),
          after: given.string(flags.after),
          first: given.bool(flags.first),
          last: given.bool(flags.last),
          json: given.bool(flags.json),
        },
        registry,
      ),
  },
  {
    name: commands.track,
    summary: 'Add, change, remove or list tracks. A track groups items.',
    usage: [
      `${commandText(commandLines.trackAdd)} ID ${flagText(flags.name)} TEXT [${flagText(flags.roadmap)}] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.trackList)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.trackUpdate)} ID ${flagText(flags.name)} TEXT [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.trackRemove)} ID [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.name]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `With ${trackCommands.add} or ${trackCommands.update}: the name of the track. One line of at most ${trackLimits.maxNameChars} characters.`,
      },
      [flags.roadmap]: {
        type: 'boolean',
        description: `With ${trackCommands.add}: the track is part of the roadmap.`,
      },
    },
    run: (given, deps) =>
      runTrack(
        deps,
        { home: given.string(flags.home), words: given.positionals(), name: given.string(flags.name), roadmap: given.bool(flags.roadmap) },
        registry,
      ),
  },
  {
    name: commands.epic,
    summary: 'Add, change, list or remove epics. An epic groups items.',
    usage: [
      `${commandText(commandLines.epicAdd)} ${flagText(flags.title)} TEXT [${flagText(flags.project)} ID] [${flagText(flags.priority)} ${epicLimits.priorities.join('|')}] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.epicAdd)} ${flagText(flags.fromLabel)} TEXT [${flagText(flags.title)} TEXT] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.epicUpdate)} ID [${flagText(flags.title)} TEXT] [${flagText(flags.project)} ID] [${flagText(flags.priority)} ${epicLimits.priorities.join('|')}] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.epicList)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.epicRemove)} ID [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.title]: { type: 'string', placeholder: 'TEXT', description: `The title of the epic. Use at most ${epicLimits.maxTitleChars} characters.` },
      [flags.project]: { type: 'string', placeholder: 'ID', description: 'The id of a project in the config.' },
      [flags.priority]: { type: 'string', placeholder: epicLimits.priorities.join('|'), description: 'The priority of the epic.' },
      [flags.fromLabel]: { type: 'string', placeholder: 'TEXT', description: 'Move all items with this exact epic label to the new epic.' },
    },
    run: (given, deps) => runEpic(deps, {
      home: given.string(flags.home), words: given.positionals(), title: given.string(flags.title),
      project: given.string(flags.project), priority: given.string(flags.priority), fromLabel: given.string(flags.fromLabel),
    }, registry),
  },
  {
    name: commands.request,
    summary:
      `Add a ${requestWords.request} for the ${roles.owner}, list the open ${requestWords.requests}, close a ${requestWords.request} with no answer or with a decision that the ${requestDeciders.coordinator} or a ${requestDeciders.delegate} made, ` +
      `close a ${requestWords.request} to pass on an answer of the ${roles.owner}, log a decision that no ${requestWords.request} asked for, add or remove a doc of an open ${requestWords.request}, correct one, or move one in the list.`,
    usage: [
      `${commandText(commandLines.requestAdd)} ${flagText(flags.title)} TEXT ${flagText(flags.question)} TEXT [${flagText(flags.option)} KEY=TEXT]... [${flagText(flags.recommend)} KEY] [${flagText(flags.kind)} KIND] [${flagText(flags.field)} LABEL=TEXT]... [${flagText(flags.why)} KEY=TEXT]... [${flagText(flags.doc)} DOC]... [${flagText(flags.later)}] [${flagText(flags.item)} ID ${flagText(flags.ref)} REF ${flagText(flags.head)} HEAD] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestList)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestClose)} ID [${flagText(flags.madeBy)} WHO ${flagText(flags.decision)} TEXT] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestClose)} ID ${flagText(flags.relayed)} [${flagText(flags.relayedBy)} NAME] ${flagText(flags.decision)} TEXT [${flagText(flags.since)} STAMP] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestLog)} ${flagText(flags.title)} TEXT ${flagText(flags.madeBy)} WHO ${flagText(flags.decision)} TEXT [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestLog)} ${flagText(flags.relayed)} [${flagText(flags.relayedBy)} NAME] ${flagText(flags.title)} TEXT ${flagText(flags.decision)} TEXT [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestDoc)} ID PATH|NAME:PATH|https://... [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestDoc)} ID TEXT ${flagText(flags.remove)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestUpdate)} ID [${flagText(flags.title)} TEXT] [${flagText(flags.question)} TEXT] [${flagText(flags.kind)} KIND] [${flagText(flags.now)} | ${flagText(flags.later)}] [${flagText(flags.option)} KEY=TEXT]... [${flagText(flags.recommend)} KEY] [${flagText(flags.why)} KEY=TEXT]... [${flagText(flags.field)} LABEL=TEXT]... [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.requestRank)} ID ${flagText(flags.after)} ID|${flagText(flags.first)}|${flagText(flags.last)} [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.title]: {
        type: 'string',
        placeholder: 'TEXT',
        description:
          `With ${requestCommands.add} and ${requestCommands.update}: the title of the ${requestWords.request}. With ${requestCommands.log}: the title of the decision. ` +
          `One line of at most ${boardTextLimits.maxTitleChars} characters.`,
      },
      [flags.question]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `With ${requestCommands.add} and ${requestCommands.update}: the question for the ${roles.owner}. One line of at most ${boardTextLimits.maxQuestionChars} characters.`,
      },
      [flags.option]: {
        type: 'string',
        multiple: true,
        placeholder: 'KEY=TEXT',
        description:
          `With ${requestCommands.add} and ${requestCommands.update}: one answer that the ${roles.owner} can give. The key is one word, and the text is one line of at most ${boardTextLimits.maxOptionChars} characters. ` +
          `Repeat the flag for more answers, at most ${boardTextLimits.maxOptions}. With ${requestCommands.update}, the options that you give replace all stored options.`,
      },
      [flags.recommend]: {
        type: 'string',
        placeholder: 'KEY',
        description: `With ${requestCommands.add} and ${requestCommands.update}: the key of the answer that you recommend. It names the key of an ${flagText(flags.option)} that you give.`,
      },
      [flags.kind]: {
        type: 'string',
        placeholder: 'KIND',
        description:
          `With ${requestCommands.add} and ${requestCommands.update}: ${Object.values(requestKinds).join('|')}. The default of ${requestCommands.add} is ${requestKinds.decision}. ` +
          `Use 1 to ${boardTextLimits.maxOptions} options. An information ${requestWords.request} can have no options. If it has none, close it without an answer.`,
      },
      [flags.field]: {
        type: 'string',
        multiple: true,
        placeholder: 'LABEL=TEXT',
        description:
          `With ${requestCommands.add} and ${requestCommands.update}: a label and its text. If the setup declares a field of this name for a ${requestWords.request}, its rule checks the text. Another label is a free label. ` +
          `With ${requestCommands.update}, the fields that you give replace all stored free fields. The fields of a link stay. ` +
          `Use no repeated label or reserved link label. A ${requestWords.request} has at most ${boardTextLimits.maxRequestFields} fields, and a link uses four. ` +
          `The label has 1 to ${boardTextLimits.maxFieldLabelChars} characters; the text has 1 to ${boardTextLimits.maxFieldTextChars}. ` +
          `Use one line with no hidden character. Split at the first equals sign.`,
      },
      [flags.why]: {
        type: 'string',
        multiple: true,
        placeholder: 'KEY=TEXT',
        description:
          `With ${requestCommands.add} and ${requestCommands.update}: the asker's reason for the option with this key. ` +
          `Each key must name an ${flagText(flags.option)} and can appear only once. ` +
          `Use one line of 1 to ${boardTextLimits.maxWhyChars} characters with no hidden character. Split at the first equals sign.`,
      },
      [flags.doc]: {
        type: 'string',
        multiple: true,
        placeholder: 'DOC',
        description:
          `With ${requestCommands.add}: link a doc, not its text. Repeat at most ${boardTextLimits.maxRequestDocs} times with no repeated doc. ` +
          `Use a relative path inside the ${program} folder, NAME:PATH for a file of a folder in ${keys.root.docFolders}, or an https address. ` +
          `Use no dot part, no link and no ${files.localConfig}. The token check reads each file. ` +
          `For an open ${requestWords.request}, use ${commandText(commandLines.requestDoc)} ID DOC in the pane of the ${roles.coordinator}. ` +
          `Both forms need a local tracker. A repeated ${requestCommands.doc} action makes no commit.`,
      },
      [flags.remove]: {
        type: 'boolean',
        description: `With ${requestCommands.doc}: remove the doc with this exact stored text. It needs no file and no folder.`,
      },
      [flags.later]: {
        type: 'boolean',
        description:
          `With ${requestCommands.add} and ${requestCommands.update}: put the ${requestWords.request} in the group ${requestGroups.later}, for a ${requestWords.request} that can wait. ` +
          `Without it, ${requestCommands.add} puts the ${requestWords.request} in the group ${requestGroups.now}, and ${requestCommands.update} keeps the group.`,
      },
      [flags.now]: {
        type: 'boolean',
        description: `With ${requestCommands.update}: put the ${requestWords.request} in the group ${requestGroups.now}. It does not go with ${flagText(flags.later)}.`,
      },
      [flags.item]: {
        type: 'string',
        placeholder: 'ID',
        description:
          `With ${requestCommands.add}: link the ${requestWords.request} to this open board item. ` +
          `Use ${flagText(flags.item)}, ${flagText(flags.ref)} and ${flagText(flags.head)} together. ` +
          `Use exactly the option keys ${approvalOptions.go} and ${approvalOptions.stop}.`,
      },
      [flags.ref]: {
        type: 'string',
        placeholder: 'REF',
        description: `With ${requestCommands.add}: the reference for the record check of the ${roles.recipe}.`,
      },
      [flags.head]: {
        type: 'string',
        placeholder: 'HEAD',
        description: `With ${requestCommands.add}: the full head for the record check of the ${roles.recipe}.`,
      },
      [flags.madeBy]: {
        type: 'string',
        placeholder: 'WHO',
        description:
          `With ${requestCommands.close} and ${requestCommands.log}: who made the decision, ${Object.values(requestDeciders).join(' or ')}. ` +
          `Use it only for a ${requestWords.request} that is not an approval point. ` +
          `A ${requestDeciders.delegate} is another session, for example an orchestrating agent, that makes the decision for the ${roles.owner}. ` +
          `The row of the log names who made it, and it has no ${roles.owner} authority. It is never an answer of the ${roles.owner}. ` +
          `${flagText(flags.relayed)} takes no ${flagText(flags.madeBy)}.`,
      },
      [flags.decision]: {
        type: 'string',
        placeholder: 'TEXT',
        description:
          `With ${requestCommands.close} and ${requestCommands.log}, together with ${flagText(flags.madeBy)} or ${flagText(flags.relayed)}: ` +
          `the decision. Use at most ${boardTextLimits.maxDecisionChars} characters and ${boardTextLimits.maxDecisionLines} lines. ` +
          `Type the decision as it is, with no prefix. For a linked relay, give the exact option key.`,
      },
      [flags.relayed]: {
        type: 'boolean',
        description:
          `With ${requestCommands.close} and ${requestCommands.log}: pass on an answer that the ${roles.owner} gave to you, the ${requestDeciders.coordinator}. ` +
          `Run it only in the pane of the ${requestDeciders.coordinator}. It needs ${flagText(flags.decision)}. ` +
          `The row of the log names the ${requestDeciders.coordinator} and says: ${relayedMarker}. ` +
          `It is never an answer of the ${roles.owner}, and the ${requestWords.request} can not get one afterwards.`,
      },
      [flags.relayedBy]: {
        type: 'string',
        placeholder: 'NAME',
        description:
          `With ${flagText(flags.relayed)}: the person or the session that passed the answer of the ${roles.owner} on to you. ` +
          `It is one word of at most ${boardLimits.maxTokenChars} letters, digits, dots, hyphens and underscores, and not ${roles.owner}, ${requestDeciders.coordinator} or ${requestDeciders.delegate}. ` +
          `The row of the log keeps the name. It is no proof and changes no rule.`,
      },
      [flags.since]: {
        type: 'string',
        placeholder: 'STAMP',
        description:
          `With ${requestCommands.close} and ${flagText(flags.relayed)}: the time of the ${requestWords.request} text that the ${roles.owner} answered. ` +
          `Copy "${requestRowKeys.changedAt}" from "${commandText(commandLines.requestList)} ${flagText(flags.json)}", or "${requestRowKeys.openedAt}" if the ${requestWords.request} never changed. ` +
          `A ${requestWords.request} that changed needs it. If the ${requestWords.request} changed after that time, the relay stops.`,
      },
      [flags.after]: {
        type: 'string',
        placeholder: 'ID',
        description: `With ${requestCommands.rank}: put the ${requestWords.request} directly after this open ${requestWords.request}. A rank changes only the order.`,
      },
      [flags.first]: {
        type: 'boolean',
        description: `With ${requestCommands.rank}: put the ${requestWords.request} at the start of the list.`,
      },
      [flags.last]: {
        type: 'boolean',
        description: `With ${requestCommands.rank}: put the ${requestWords.request} at the end of the list.`,
      },
    },
    run: (given, deps) =>
      runRequest(
        deps,
        {
          home: given.string(flags.home),
          words: given.positionals(),
          title: given.string(flags.title),
          question: given.string(flags.question),
          kind: given.string(flags.kind),
          fields: given.strings(flags.field),
          whys: given.strings(flags.why),
          docs: given.strings(flags.doc),
          options: given.strings(flags.option),
          recommend: given.string(flags.recommend),
          decider: given.string(flags.madeBy),
          decision: given.string(flags.decision),
          relayed: given.bool(flags.relayed),
          relayedBy: given.string(flags.relayedBy),
          later: given.bool(flags.later),
          now: given.bool(flags.now),
          since: given.string(flags.since),
          after: given.string(flags.after),
          first: given.bool(flags.first),
          last: given.bool(flags.last),
          remove: given.bool(flags.remove),
          item: given.string(flags.item),
          ref: given.string(flags.ref),
          head: given.string(flags.head),
        },
        registry,
      ),
  },
  {
    name: commands.decide,
    summary: `Record the answer of the ${roles.owner} in your own terminal window, or read one ${requestWords.request} in any session.`,
    usage: [
      `${commandText(commands.decide)} ID OPTION [${flagText(flags.note)} TEXT] [${flagText(flags.home)} DIR]`,
      `${commandText(`${commands.decide} ${decideWords.read}`)} ID [${flagText(flags.json)}] [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`) + `\n\nRead exit codes: 0 for a matching record, 1 for no ${roles.owner} proof, 2 for usage, 4 for a stop.`,
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.note]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `The reason for the answer. One line of 1 to ${boardTextLimits.maxNoteChars} characters. It goes into the profile record only.`,
      },
    },
    run: (given, deps) => {
      const words = given.positionals();
      const home = given.string(flags.home);
      const note = given.string(flags.note);
      if (words[0] === decideWords.read) return runDecideRead(deps, { home, words: words.slice(1), note }, registry);
      return runDecide(deps, { home, words, note, json: given.bool(flags.json) }, registry);
    },
  },
  {
    name: commands.queue,
    summary: 'Add, change, remove or show the rows of the queue. The queue is the order of finished work that waits for an approval point.',
    usage: [
      `${commandText(commandLines.queueSet)} NAME [${flagText(flags.item)} ID]... [${flagText(flags.note)} TEXT] [${flagText(flags.releaseGroup)} TEXT] [${flagText(flags.field)} NAME=VALUE]... [${flagText(flags.position)} N] [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.queueShow)} [${flagText(flags.home)} DIR]`,
      `${commandText(commandLines.queueRemove)} NAME [${flagText(flags.home)} DIR]`,
    ].join(`\n${' '.repeat('Usage: '.length)}`),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.item]: {
        type: 'string',
        multiple: true,
        placeholder: 'ID',
        description:
          `With ${queueCommands.set}: an item of the row. The flag sets the whole list of the row, so repeat it for each item. ` +
          `A row holds at most ${queueLimits.maxRowItems} items.`,
      },
      [flags.note]: {
        type: 'string',
        placeholder: 'TEXT',
        description: `With ${queueCommands.set}: a note for the row. One line of at most ${boardTextLimits.maxTextChars} characters.`,
      },
      [flags.releaseGroup]: {
        type: 'string',
        placeholder: 'TEXT',
        description:
          `With ${queueCommands.set}: the group of the row. ${commandText(commandLines.queueShow)} lists the rows under one heading for each group. ` +
          `One line of at most ${boardTextLimits.maxReleaseGroupChars} characters. A new text replaces the old one. The group can not be cleared.`,
      },
      [flags.field]: {
        type: 'string',
        multiple: true,
        placeholder: 'NAME=VALUE',
        description:
          `With ${queueCommands.set}: set a field of the ${roles.owner} on the row. The setup declares the fields and their values. ` +
          'Repeat the flag for more fields.',
      },
      [flags.position]: {
        type: 'string',
        placeholder: 'N',
        description: `With ${queueCommands.set}: the place of the row in the queue, counted from 1. A new row goes to the end when the flag is absent.`,
      },
    },
    run: (given, deps) =>
      runQueue(
        deps,
        {
          home: given.string(flags.home),
          words: given.positionals(),
          items: given.strings(flags.item),
          note: given.string(flags.note),
          releaseGroup: given.string(flags.releaseGroup),
          fields: given.strings(flags.field),
          position: given.string(flags.position),
        },
        registry,
      ),
  },
  {
    name: commands.lock,
    summary: 'Run one heavy command, such as a full test run, after the other heavy runs of this user have ended.',
    usage: `${commandText(commandLines.lockRun)} [${flagText(flags.priority)}] -- COMMAND [ARG]...`,
    positionals: true,
    terminator: 'required',
    usageMessage: (message) => lockLine(lockWords.usage, message),
    options: {
      [flags.priority]: {
        type: 'boolean',
        description: `Go before the runs that wait. Only one run can hold the priority, so use it only when the ${roles.coordinator} says so.`,
      },
    },
    run: (given, deps) =>
      runLock(deps, {
        words: given.positionals(),
        childArgv: given.afterTerminator(),
        priority: given.bool(flags.priority),
        json: given.bool(flags.json),
      }),
  },
  hookCommandFor(registry),
  {
    name: commands.state,
    summary: 'List or undo board file changes, or check a state commit for Git.',
    usage: [commandText(commandLines.stateGuard),
      `${commandText(commandLines.stateRepair)} [${flagText(flags.undo)}] [${flagText(flags.home)} DIR] [${flagText(flags.json)}]`].join('\n       '),
    positionals: true,
    options: {
      [flags.home]: foundHomeOption,
      [flags.undo]: { type: 'boolean', description: 'Copy changed board files before you restore them from the last commit.' },
    },
    run: (given, deps) => runState(deps,
      { words: given.positionals(), home: given.string(flags.home), undo: given.bool(flags.undo), json: given.bool(flags.json) }, registry),
  },
  {
    name: commands.version,
    summary: 'Print the version and the commit of the build.',
    usage: commandText(commands.version),
    options: {},
    run: async () => ok(runVersion(FACTORY_BUILD)),
  },
];

/**
 * The commands: the rows of the core, then the rows that each recipe of the registry adds through its `commands` hook. A name
 * has one row, the first one. A row of a recipe therefore never replaces a command of the core.
 */
export const commandTableFor = (registry: RecipeRegistry): readonly Command[] => {
  const host = recipeHostFor(registry);
  const rows = [...coreCommandsFor(registry), ...registry.flatMap((entry) => entry.commands?.(host) ?? [])];
  return rows.filter((row, index) => rows.findIndex((other) => other.name === row.name) === index);
};

/** The commands of the package: the table for the package registry. */
export const commandTable: readonly Command[] = commandTableFor(recipes);

type ParsedValue = string | boolean | readonly (string | boolean)[] | undefined;

const toDescriptor = (option: FlagOption): NonNullable<ParseArgsConfig['options']>[string] => ({
  type: option.type,
  ...(option.multiple === true ? { multiple: true } : {}),
  ...(option.short === undefined ? {} : { short: option.short }),
});

const toGiven = (
  values: Readonly<Record<string, ParsedValue>>,
  words: readonly string[],
  childWords: readonly string[] = [],
): Given => ({
  positionals: () => words,
  afterTerminator: () => childWords,
  string: (name) => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  },
  strings: (name) => {
    const value = values[name];
    if (typeof value === 'string') return [value];
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  },
  bool: (name) => values[name] === true,
});

/** The most words that a command with the double dash rule takes before the double dash: the subcommand. */
const WORDS_BEFORE_TERMINATOR = 1;

export const parseFlags = (
  args: readonly string[],
  options: Readonly<Record<string, FlagOption>>,
  allowPositionals = false,
  terminator?: Command['terminator'],
): CliResult<Given> => {
  const descriptors = Object.fromEntries(
    Object.entries(options).map(([name, option]) => [name, toDescriptor(option)]),
  );
  const runnerFlag = flagText(flags.runner);
  const runnerForm = Object.hasOwn(options, flags.runner) && args.some((arg) => arg === runnerFlag || arg.startsWith(`${runnerFlag}=`));
  const refuseRunner = () => safetyRefusal(
    `the refresh runner takes only ${runnerFlag} TOKEN and ${flagText(flags.home)} DIR. Run "${commandText(`${commands.refresh} ${flagText(flags.result)}`)}" for the result.`,
    `Run "${commandText(commands.refresh)} ${flagText(flags.help)}".`,
  );
  try {
    const parsed = parseArgs({
      args: [...args],
      options: descriptors,
      strict: true,
      allowPositionals: allowPositionals || terminator !== undefined,
      tokens: true,
    });
    if (runnerForm && (parsed.tokens.length !== 2 ||
      typeof parsed.values[flags.runner] !== 'string' || typeof parsed.values[flags.home] !== 'string')) return refuseRunner();
    if (terminator === undefined) return ok(toGiven(parsed.values, parsed.positionals));

    const stop = parsed.tokens.find((token) => token.kind === 'option-terminator');
    const childWords = stop === undefined ? [] : args.slice(stop.index + 1);
    const words = parsed.positionals.slice(0, parsed.positionals.length - childWords.length);
    // This check comes before the help check, so that a line with a stray word never prints help.
    if (words.length > WORDS_BEFORE_TERMINATOR) {
      return usageError(`too many words before the double dash: "${words[WORDS_BEFORE_TERMINATOR]}"`);
    }
    if (stop !== undefined && parsed.values[flags.help] === true) {
      return usageError(`${flagText(flags.help)} takes no double dash`);
    }
    return ok(toGiven(parsed.values, words, childWords));
  } catch (cause) {
    return runnerForm ? refuseRunner() : usageError(cause instanceof Error ? cause.message : 'cannot read the flags');
  }
};

const flagLine = (name: string, option: FlagOption): string => {
  const placeholder = option.placeholder === undefined ? '' : ` ${option.placeholder}`;
  const short = option.short === undefined ? '' : `-${option.short}, `;
  return `  ${`${short}${flagText(name)}${placeholder}`.padEnd(26)}${option.description}`;
};

const flagBlock = (title: string, options: Readonly<Record<string, FlagOption>>): string[] => [
  title,
  ...Object.entries(options).map(([name, option]) => flagLine(name, option)),
];

export const renderHelp = (table: readonly Command[] = commandTable): string =>
  [
    `${program} ${FACTORY_VERSION}`,
    '',
    `Usage: ${program} <command> [flags]`,
    '',
    'Commands:',
    ...table.map((command) => `  ${command.name.padEnd(10)}${command.summary}`),
    `  ${commands.help.padEnd(10)}Show this help.`,
    '',
    ...flagBlock('Flags for all commands:', globalOptions),
    '',
    `Run "${program} <command> ${flagText(flags.help)}" to see the flags of one command.`,
    `Run "${commandText(commands.help)} ${helpTopics.words}" to see what the words of ${program} mean.`,
    '',
  ].join('\n');

export const renderCommandHelp = (command: Command): string =>
  [
    `Usage: ${command.usage}`,
    '',
    command.summary,
    '',
    ...(Object.keys(command.options).length > 0 ? [...flagBlock('Flags:', command.options), ''] : []),
    ...flagBlock('Flags for all commands:', globalOptions),
    '',
  ].join('\n');
