import type { DecisionRecorded } from '../board/contract.js';
import { chosenOptionOf, type DecideRequest } from '../board/decide.js';
import { checkGivenBy, checkNoteText } from '../board/edit.js';
import { checkSince, checkUnchangedSince } from '../board/requests.js';
import type { CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import {
  boardIds,
  boardLimits,
  commands,
  commandText,
  decideReadLabels,
  decideWords,
  decisionLogKeys,
  flags,
  flagText,
  notStated,
  requestWords,
  schemaIds,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { openBoard } from './board-open.js';
import { shown, usageFor } from './board-words.js';

export interface DecideOptions {
  readonly home: string | undefined;
  /** The words after the command: the id of a request, then the key of the option. */
  readonly words: readonly string[];
  /** Who gave the answer, or undefined for no statement. */
  readonly givenBy: string | undefined;
  /** The reason for the answer, or undefined for none. */
  readonly note: string | undefined;
  /** The time of the request text that the answer is for, or undefined for no pin. */
  readonly since: string | undefined;
}

interface Parsed {
  readonly id: string;
  readonly option: string;
  readonly givenBy: string | null;
  readonly note: string | null;
  readonly since: string | undefined;
}

const needsUsage = usageFor(commands.decide);

/** The words and the flags. A fault is a usage error (exit 2) that comes before any read. */
const parse = ({ words, givenBy, note, since }: DecideOptions): CliResult<Parsed> => {
  const [id = '', option = ''] = words;
  if (id === decideWords.read) return needsUsage(`The answer form does not take ${decideWords.read}. Run ${commandText(`${commands.decide} ${decideWords.read}`)} <D-n>.`);
  if (words.length !== 2) {
    return needsUsage(`${commands.decide} takes two arguments: the id of a ${requestWords.request} and the key of an option`);
  }
  if (!boardIds.canonicalRequest.test(id)) return needsUsage(`${shown(id)} is not the id of a ${requestWords.request}. An id has the form D-1`);
  if (!boardLimits.tokenPattern.test(option)) {
    return needsUsage(`${shown(option)} is not the key of an option. A key is one word of at most ${boardLimits.maxTokenChars} characters`);
  }
  const name = givenBy === undefined ? ok(null) : checkGivenBy(givenBy);
  if (!name.ok) return name;
  const reason = note === undefined ? ok(null) : checkNoteText(commands.note, note);
  if (!reason.ok) return reason;
  const pin = since === undefined ? ok(undefined) : checkSince(since);
  return pin.ok ? ok({ id, option, givenBy: name.value, note: reason.value, since }) : pin;
};

/** The same command with a new pin. */
const againLine = ({ id, option, givenBy, note }: Parsed, since: string): string => [
  commandText(commands.decide), id, option,
  ...(givenBy === null ? [] : [flagText(flags.madeBy), shellWord(givenBy)]),
  ...(note === null ? [] : [flagText(flags.note), shellWord(note)]),
  flagText(flags.since), since,
].join(' ');

const textLine = (text: string): OutLine => ({ level: 'text', text });

const answerOf = ({ title }: DecideRequest, { id, option, path }: DecisionRecorded, givenBy: string | null, at: string): CommandOutput => ({
  lines: [
    textLine(`Recorded the answer ${option} for ${id}: ${displayLine(title.trim(), requestWords.maxCellChars)}`),
    textLine(`${decideReadLabels.givenBy}: ${givenBy === null ? notStated : displayLine(givenBy)}`),
    textLine(`Profile record: ${displayLine(path)}`),
  ],
  json: { schema: schemaIds.decide, id, option, [decisionLogKeys.givenBy]: givenBy, [decisionLogKeys.at]: at, record: path },
  warnings: [],
  failed: false,
});

/**
 * `decide ID OPTION`: record the answer to an open request, in one state commit. The words and the flags come first (exit 2). Then the
 * board reads the request, and the pin and the option are checked. The connector reads the request again under the lock.
 */
export const runDecide = async (deps: Deps, options: DecideOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const parsed = parse(options);
  if (!parsed.ok) return parsed;
  const { id, option, givenBy, note, since } = parsed.value;
  const board = await openBoard(deps, options.home, registry, commands.decide);
  if (!board.ok) return board;
  const { connector } = board.value;
  const request = await connector.decisionRequest(id);
  if (!request.ok) return request;
  const { changedAt, openedAt } = request.value;
  const same = checkUnchangedSince(id, changedAt ?? openedAt, since, (time) => againLine(parsed.value, time));
  if (!same.ok) return same;
  const chosen = chosenOptionOf(request.value, option);
  if (!chosen.ok) return chosen;
  const at = deps.now().toISOString();
  const recorded = await connector.recordDecision({ request: request.value, option: chosen.value.key, givenBy, note, at });
  return recorded.ok ? ok(answerOf(request.value, recorded.value, givenBy, at)) : recorded;
};
