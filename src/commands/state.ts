import { join, relative } from 'node:path';
import { usageError, type CliResult } from '../cli/errors.js';
import { findLostAnswers } from '../board/repair-answers.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { shownPath } from '../core/root-paths.js';
import { commands, commandLines, commandText, files, flags, flagText, schemaIds, stateCommands, stateRepair } from '../names.js';
import { recipes, type RecipeRegistry } from '../recipes/index.js';
import { deletedBackupsText } from '../state/kept-texts.js';
import { layoutOf } from '../state/layout.js';
import { listRepair, undoRepair, type LostAnswers } from '../state/repair.js';
import { openNodeConfig } from './board-open.js';

export interface StateOptions {
  /** The words after the command: the subcommand, then its arguments. */
  readonly words: readonly string[];
  readonly home?: string | undefined;
  readonly undo?: boolean;
  readonly json?: boolean;
}

const SUBCOMMANDS = Object.values(stateCommands).join(', ');

const needsUsage = (what: string): CliResult<never> =>
  usageError(what, `Run "${commandText(commands.state)} ${flagText(flags.help)}".`);

const textLine = (text: string): OutLine => ({ level: 'text', text });
const pathLines = (title: string, paths: readonly string[]): OutLine[] =>
  paths.length === 0 ? [] : [textLine(title), ...paths.map((path) => textLine(`  ${shownPath(path)}`))];
const NOTHING = 'No board files need repair. The previous write can be saved already. Look at the board before you repeat a command.';

/** The answers that only the log on disk holds, so a person can record them again after an undo. */
const lostAnswerLines = (answers: LostAnswers): OutLine[] => {
  if (answers === null) return [textLine(`${files.decisionLog} can not be read, so its answers are not in this list.`)];
  if (answers.length === 0) return [];
  const shown = answers.slice(0, stateRepair.maxShownAnswers);
  return [
    textLine('Answers that the last commit does not hold:'),
    ...shown.map(({ item, decision }) => textLine(`  ${displayLine(item)}: ${displayLine(decision)}`)),
    ...(answers.length > shown.length ? [textLine(`  and ${answers.length - shown.length} more`)] : []),
  ];
};

const runRepair = async (deps: Deps, options: StateOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const opened = await openNodeConfig(deps, options.home, registry, commands.state);
  if (!opened.ok) return opened;
  const layout = layoutOf(opened.value.home);
  const schema = schemaIds.stateRepair;
  if (options.undo !== true) {
    const listed = await listRepair(deps, layout, findLostAnswers);
    if (!listed.ok) return listed;
    const { changed, other, answers } = listed.value;
    const lines = changed.length === 0 ? [textLine(NOTHING)] : pathLines('Board files that changed:', changed);
    const notes = lostAnswerLines(answers);
    if (options.json === true) for (const { text } of notes) deps.warn(text);
    return ok({ lines: [...lines, ...pathLines('Other changes:', other), ...notes],
      json: { schema, action: stateRepair.list, changed, other }, warnings: [], failed: false });
  }
  const undone = await undoRepair(deps, layout, findLostAnswers);
  if (!undone.ok) return undone;
  const { restored, removed, left, copies, problem, answers, removedBackups } = undone.value;
  const lines = [...pathLines('Restored:', restored), ...pathLines('Removed:', removed), ...pathLines('Still changed:', left), ...pathLines('Private copies:', copies)];
  if (problem !== null) lines.unshift(textLine(problem));
  if (lines.length === 0) lines.push(textLine(NOTHING));
  const notes = lostAnswerLines(answers);
  if (options.json === true) {
    if (problem !== null) deps.warn(problem);
    for (const { text } of notes) deps.warn(text);
  }
  const failed = problem !== null || left.length > 0;
  const deleted = deletedBackupsText(layout.home, removedBackups);
  const backupsDir = relative(layout.home, layout.backupsDir);
  return ok({ lines: [...[...lines, ...notes].map((line): OutLine => failed ? { ...line, level: 'fail' } : line),
    ...(deleted === null ? [] : [textLine(deleted)])],
    json: { schema, action: stateRepair.undo, restored, removed, left, copies,
      ...(removedBackups.length === 0 ? {} : { removedBackups: removedBackups.map((name) => join(backupsDir, name)) }) },
    warnings: [], failed });
};

/** `state repair` lists or undoes changes of the board files. */
export const runState = async (deps: Deps, options: StateOptions, registry: RecipeRegistry = recipes): Promise<CliResult<CommandOutput>> => {
  const [subcommand, ...args] = options.words;
  switch (subcommand) {
    case undefined:
      return needsUsage(`${commandText(commands.state)} needs a subcommand: ${SUBCOMMANDS}`);
    case stateCommands.repair:
      return args.length === 0 ? runRepair(deps, options, registry) : needsUsage(`${commandText(commandLines.stateRepair)} takes no argument`);
    default:
      return needsUsage(`unknown subcommand ${JSON.stringify(subcommand)}. The subcommands are: ${SUBCOMMANDS}`);
  }
};
