import type { BoardTrack, LocalBoard, TrackAddInput } from '../board/contract.js';
import type { CliResult } from '../cli/errors.js';
import { displayLine, tableLines, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, commandText, flags, flagText, itemWords, schemaIds, trackCommands } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { openBoard } from './board-open.js';
import { shown, usageFor } from './board-words.js';

export interface TrackOptions {
  readonly home: string | undefined;
  /** The words after the command: the subcommand, then its argument. */
  readonly words: readonly string[];
  readonly name: string | undefined;
  readonly roadmap: boolean;
}

type Subcommand = (typeof trackCommands)[keyof typeof trackCommands];

const SUBCOMMANDS = Object.values(trackCommands).join(', ');

const needsUsage = usageFor(commands.track);

const subcommandOf = (word: string): Subcommand | undefined => Object.values(trackCommands).find((candidate) => candidate === word);

const textLine = (line: string): OutLine => ({ level: 'text', text: line });

const trackJson = (track: BoardTrack, action: typeof trackCommands.add | typeof trackCommands.update): JsonDoc => ({
  schema: schemaIds.track,
  action,
  track: { id: track.id, name: track.name, roadmap: track.roadmap },
});

const addAnswer = (track: BoardTrack): CommandOutput => ({
  lines: [textLine(`Added the track ${displayLine(track.id)}: ${displayLine(track.name, itemWords.maxCellChars)}${track.roadmap ? ' (roadmap)' : ''}`)],
  json: trackJson(track, trackCommands.add),
  warnings: [],
  failed: false,
});

const listAnswer = (tracks: readonly BoardTrack[]): CommandOutput => {
  const rows = tracks.map((track) => [
    displayLine(track.id, itemWords.maxCellChars),
    displayLine(track.name, itemWords.maxCellChars),
    track.roadmap ? itemWords.roadmapYes : itemWords.roadmapNo,
  ]);
  return {
    lines: tracks.length === 0 ? [textLine('No tracks yet.')] : tableLines(Object.values(itemWords.trackListColumns), rows),
    json: { schema: schemaIds.trackList, tracks: tracks.map((track) => ({ id: track.id, name: track.name, roadmap: track.roadmap })) },
    warnings: [],
    failed: false,
  };
};

type Action =
  | { readonly kind: typeof trackCommands.add; readonly input: TrackAddInput }
  | { readonly kind: typeof trackCommands.list }
  | { readonly kind: typeof trackCommands.update; readonly id: string; readonly name: string }
  | { readonly kind: typeof trackCommands.remove; readonly id: string };

const refuseStrayFlags = (subcommand: Subcommand, options: TrackOptions): CliResult<void> => {
  const command = commandText(`${commands.track} ${subcommand}`);
  if (options.name !== undefined && (subcommand === trackCommands.list || subcommand === trackCommands.remove)) {
    return needsUsage(`the flag ${flagText(flags.name)} is not for ${command}`);
  }
  return options.roadmap && subcommand !== trackCommands.add
    ? needsUsage(`the flag ${flagText(flags.roadmap)} is not for ${command}`)
    : ok(undefined);
};

/** Check the words and the flags. A usage error (exit 2) from here comes before the node is found and before any lock. */
const parseAction = (options: TrackOptions): CliResult<Action> => {
  const [word, ...args] = options.words;
  if (word === undefined) return needsUsage(`${commandText(commands.track)} needs a subcommand: ${SUBCOMMANDS}`);
  const subcommand = subcommandOf(word);
  if (subcommand === undefined) return needsUsage(`unknown subcommand ${shown(word)}. The subcommands are: ${SUBCOMMANDS}`);
  const stray = refuseStrayFlags(subcommand, options);
  if (!stray.ok) return stray;
  if (subcommand === trackCommands.list) {
    return args.length > 0 ? needsUsage(`${subcommand} takes no argument`) : ok({ kind: subcommand });
  }
  const [id, ...rest] = args;
  if (id === undefined || rest.length > 0) return needsUsage(`${subcommand} takes one argument: the id of the track`);
  switch (subcommand) {
    case trackCommands.remove:
      return ok({ kind: subcommand, id });
    case trackCommands.update:
      return options.name === undefined ? needsUsage(`${subcommand} needs ${flagText(flags.name)} TEXT`) : ok({ kind: subcommand, id, name: options.name });
    case trackCommands.add:
      return options.name === undefined ? needsUsage(`${subcommand} needs ${flagText(flags.name)} TEXT`) : ok({ kind: subcommand, input: { id, name: options.name, roadmap: options.roadmap } });
    default: {
      const unreachable: never = subcommand;
      return unreachable;
    }
  }
};

const execute = async (connector: LocalBoard, action: Action): Promise<CliResult<CommandOutput>> => {
  switch (action.kind) {
    case trackCommands.list: {
      const tracks = await connector.listTracks();
      return tracks.ok ? ok(listAnswer(tracks.value)) : tracks;
    }
    case trackCommands.add: {
      const added = await connector.addTrack(action.input);
      return added.ok ? ok(addAnswer(added.value)) : added;
    }
    case trackCommands.update: {
      const updated = await connector.updateTrack(action.id, action.name);
      if (!updated.ok) return updated;
      const { track, changed } = updated.value;
      const name = displayLine(track.name, itemWords.maxCellChars);
      const text = changed ? `Saved the track ${track.id}: ${name}` : `Track ${track.id}: ${name} (no change)`;
      return ok({ lines: [textLine(text)], json: { ...trackJson(track, action.kind), changed }, warnings: [], failed: false });
    }
    case trackCommands.remove: {
      const removed = await connector.removeTrack(action.id);
      if (!removed.ok) return removed;
      const id = removed.value;
      return ok({ lines: [textLine(`Removed the track ${id}.`)], json: { schema: schemaIds.track, action: action.kind, id }, warnings: [], failed: false });
    }
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
};

/**
 * `track`: add, change, remove or list tracks. Check the words and flags before the node lookup.
 * The connector commits a change once and checks the tracker kind first.
 */
export const runTrack = async (deps: Deps, options: TrackOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const action = parseAction(options);
  if (!action.ok) return action;
  const board = await openBoard(deps, options.home, registry, commands.track);
  if (!board.ok) return board;
  return execute(board.value.connector, action.value);
};
