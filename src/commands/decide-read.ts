import { decisionBlockLines, type DecisionView } from '../board/decide.js';
import type { DecisionRecordOption } from '../board/decision-record.js';
import type { CliResult } from '../cli/errors.js';
import { displayLine, visibleText, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import {
  boardIds, commands, commandText, decideReadLabels as labels, decideWords, decisionLogKeys, flagText, maxDisplayWidth, notStated,
  requestStates, requestWords, schemaIds,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { openBoard } from './board-open.js';
import { shown, usageFor } from './board-words.js';

interface DecideReadOptions {
  readonly home: string | undefined;
  readonly words: readonly string[];
  /** The flags of the answer form that the caller typed. The read takes none of them. */
  readonly answerFlags: readonly string[];
}

const readCommand = commandText(`${commands.decide} ${decideWords.read}`);
const needsUsage = usageFor(commands.decide);
const escaped = (text: string | null): string | null => text === null ? null : visibleText(text);

const optionText = ({ key, text, rec }: DecisionRecordOption): string => `${key}: ${text}${rec === true ? ' (recommended)' : ''}`;

const outputOf = (view: DecisionView, columns: number): CommandOutput => {
  const { id, state, title, question, kind, options, decision, option, givenBy, date, at, note, link } = view;
  const open = state === requestStates.open;
  const textLines = (fields: readonly (readonly [string, string | null | undefined])[]): readonly OutLine[] =>
    fields.flatMap(([label, value]): OutLine[] => value === null || value === undefined ? [] : [{ level: 'text', text: `${label}: ${displayLine(value)}` }]);
  const answer = option === null ? decision : optionText(option);
  return {
    lines: [
      { level: open ? 'fail' : 'ok', text: open ? `${id} is open. It has no answer.` : `${id} is closed.` },
      ...textLines([
        [labels.title, title], [labels.kind, kind], [labels.question, question],
        ...options.map((each) => [labels.option, optionText(each)] as const),
      ]),
      ...(answer === null ? [] : decisionBlockLines(labels.answer, answer, columns).map((text): OutLine => ({ level: 'text', text }))),
      ...textLines([
        [labels.givenBy, open ? null : givenBy ?? notStated], [labels.date, at ?? date], [labels.note, note],
        [labels.point, link?.point], [labels.item, link?.item], [labels.ref, link?.ref], [labels.head, link?.head],
      ]),
    ],
    json: {
      schema: schemaIds.decideRead,
      id,
      state,
      title: escaped(title),
      request_kind: kind,
      question: escaped(question),
      options: options.map(({ key, text, rec, why }) => ({ key, text, ...(rec === undefined ? {} : { rec }), ...(why === undefined ? {} : { why }) })),
      option: option?.key ?? null,
      option_text: option?.text ?? null,
      decision: escaped(decision),
      [decisionLogKeys.givenBy]: escaped(givenBy),
      date: escaped(date),
      at: escaped(at),
      note: escaped(note),
      point: link?.point ?? null,
      board_item: link?.item ?? null,
      ref: link?.ref ?? null,
      head: link?.head ?? null,
    },
    warnings: [],
    failed: open,
  };
};

/** `decide read ID`: show one request and its answer. An open request has no answer yet, so the exit code is 1. */
export const runDecideRead = async (deps: Deps, options: DecideReadOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const [stray] = options.answerFlags;
  if (stray !== undefined) return needsUsage(`${readCommand} does not take ${flagText(stray)}`);
  const [id] = options.words;
  if (id === undefined || options.words.length !== 1) return needsUsage(`${readCommand} takes one argument: the id of a ${requestWords.request}`);
  if (!boardIds.canonicalRequest.test(id)) return needsUsage(`${shown(id)} is not the id of a ${requestWords.request}. An id has the form D-1`);
  const board = await openBoard(deps, options.home, registry, commands.decide);
  if (!board.ok) return board;
  const result = await board.value.connector.decisionRead(id);
  return result.ok ? ok(outputOf(result.value, deps.stdoutColumns() ?? maxDisplayWidth)) : result;
};
