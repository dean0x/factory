import type { BoardEpic, EpicAddInput, EpicInput, EpicList, LocalBoard } from '../board/contract.js';
import type { CliResult } from '../cli/errors.js';
import { displayLine, tableLines, type CommandOutput, type JsonDoc } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, epicCommands, flags, flagText, itemWords, schemaIds } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { openBoard } from './board-open.js';
import { shown, usageFor } from './board-words.js';

export interface EpicOptions {
  readonly home: string | undefined;
  readonly words: readonly string[];
  readonly title: string | undefined;
  readonly project: string | undefined;
  readonly priority: string | undefined;
  readonly fromLabel: string | undefined;
}

type Action =
  | { readonly kind: typeof epicCommands.add; readonly input: EpicAddInput }
  | { readonly kind: typeof epicCommands.update; readonly id: string; readonly input: EpicInput }
  | { readonly kind: typeof epicCommands.list }
  | { readonly kind: typeof epicCommands.remove; readonly id: string };

const needsUsage = usageFor(commands.epic);

const parseAction = (options: EpicOptions): CliResult<Action> => {
  const [word, id, ...rest] = options.words;
  const { title, project, priority, fromLabel } = options;
  if (fromLabel !== undefined && word !== epicCommands.add) return needsUsage(`${flagText(flags.fromLabel)} is for ${epicCommands.add} only`);
  const input: EpicInput = {
    ...(title === undefined ? {} : { title }),
    ...(project === undefined ? {} : { project }),
    ...(priority === undefined ? {} : { priority }),
  };
  if ((word === epicCommands.list || word === epicCommands.remove) && Object.keys(input).length > 0) {
    return needsUsage(`the title, project and priority flags are for ${epicCommands.add} or ${epicCommands.update} only`);
  }
  if (word === epicCommands.update && Object.keys(input).length === 0) {
    return needsUsage(`${word} needs ${flagText(flags.title)}, ${flagText(flags.project)} or ${flagText(flags.priority)}`);
  }
  switch (word) {
    case epicCommands.add:
      if (id !== undefined) return needsUsage(`${word} takes no argument`);
      if (fromLabel !== undefined) {
        if (project !== undefined || priority !== undefined) return needsUsage(`${flagText(flags.fromLabel)} takes only the ${flagText(flags.title)} option`);
        return ok({ kind: word, input: { ...input, fromLabel } });
      }
      return title === undefined ? needsUsage(`${word} needs ${flagText(flags.title)} TEXT or ${flagText(flags.fromLabel)} TEXT`) : ok({ kind: word, input: { ...input, title } });
    case epicCommands.update:
      return id === undefined || rest.length > 0 ? needsUsage(`${word} takes one epic id`) : ok({ kind: word, id, input });
    case epicCommands.list:
      return id === undefined ? ok({ kind: word }) : needsUsage(`${word} takes no argument`);
    case epicCommands.remove:
      return id === undefined || rest.length > 0 ? needsUsage(`${word} takes one epic id`) : ok({ kind: word, id });
    default: {
      const known = Object.values(epicCommands).join(', ');
      return word === undefined ? needsUsage(`epic needs a subcommand: ${known}`) : needsUsage(`unknown subcommand ${shown(word)}. The subcommands are: ${known}`);
    }
  }
};

const answer = (text: string, json: JsonDoc): CommandOutput => ({ lines: [{ level: 'text', text }], json, warnings: [], failed: false });

const listAnswer = ({ epics, unmatchedItems }: EpicList): CommandOutput => ({
  lines: [
    { level: 'text', text: `${unmatchedItems} item(s) name no epic record.` },
    ...tableLines(['ID', 'TITLE', 'PROJECT', 'PRIORITY'], epics.map((epic) => [
      epic.id, displayLine(epic.title, itemWords.maxCellChars), displayLine(epic.project ?? ''), epic.priority ?? '',
    ])),
  ],
  json: { schema: schemaIds.epic, action: epicCommands.list, epics: epics.map((epic) => ({ ...epic })), unmatchedItems },
  warnings: [],
  failed: false,
});

const changeAnswer = (action: typeof epicCommands.add | typeof epicCommands.update, epic: BoardEpic, changed: boolean): CommandOutput => {
  const verb = action === epicCommands.add ? 'Added' : 'Saved';
  const text = changed ? `${verb} epic ${epic.id}` : `Epic ${epic.id} (no change)`;
  return answer(text, { schema: schemaIds.epic, action, epic: { ...epic }, changed });
};

const execute = async (board: LocalBoard, action: Action): Promise<CliResult<CommandOutput>> => {
  switch (action.kind) {
    case epicCommands.add: {
      const added = await board.addEpic(action.input);
      if (!added.ok) return added;
      const { epic, moved } = added.value;
      if (moved === 0) return ok(changeAnswer(action.kind, epic, true));
      return ok(answer(`Added epic ${epic.id}. Moved ${moved} item(s).`, {
        schema: schemaIds.epic, action: action.kind, epic: { ...epic }, changed: true, moved,
      }));
    }
    case epicCommands.update: {
      const updated = await board.updateEpic(action.id, action.input);
      return updated.ok ? ok(changeAnswer(action.kind, updated.value.epic, updated.value.changed)) : updated;
    }
    case epicCommands.list: {
      const listed = await board.listEpics();
      return listed.ok ? ok(listAnswer(listed.value)) : listed;
    }
    case epicCommands.remove: {
      const removed = await board.removeEpic(action.id);
      if (!removed.ok) return removed;
      const { id, freeText } = removed.value;
      const note = freeText ? `. ${flagText(flags.epic)} takes free text again.` : '';
      return ok(answer(`Removed epic ${id}${note}`, { schema: schemaIds.epic, action: action.kind, id, freeText }));
    }
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
};

export const runEpic = async (deps: Deps, options: EpicOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const action = parseAction(options);
  if (!action.ok) return action;
  const board = await openBoard(deps, options.home, registry, commands.epic);
  return board.ok ? execute(board.value.connector, action.value) : board;
};
