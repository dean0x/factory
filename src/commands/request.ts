import type {
  BoardRequest,
  DecisionAskInput,
  DecisionLogInput,
  DecisionOption,
  ItemPlace,
  ItemRanked,
  RequestClosed,
  RequestField,
  RequestLink,
  RequestPatch,
  RequestSettlement,
  RequestUpdated,
} from '../board/contract.js';
import { docPlacesOf } from '../board/doc-place.js';
import { checkItemId, checkRequestId } from '../board/edit.js';
import { requestView } from '../board/list-view.js';
import type { CliResult } from '../cli/errors.js';
import { displayLine, visibleLine, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import {
  commands,
  commandText,
  decideReadLabels,
  decisionLogKeys,
  files,
  flags,
  flagText,
  notStated,
  requestCommands,
  requestGroups,
  requestKinds,
  requestRowKeys,
  requestWords,
  roles,
  schemaIds,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { openBoard, type OpenBoard } from './board-open.js';
import { shown, usageFor } from './board-words.js';

export interface RequestOptions {
  readonly home: string | undefined;
  /** The words after the command: the subcommand, then its argument. */
  readonly words: readonly string[];
  readonly title: string | undefined;
  readonly question: string | undefined;
  readonly kind: string | undefined;
  /** The `LABEL=TEXT` words of the field flag, in order. */
  readonly fields: readonly string[];
  /** The `KEY=TEXT` reasons of the why flag. Each key names an option. */
  readonly whys: readonly string[];
  readonly docs: readonly string[];
  /** The `KEY=TEXT` words of the option flag, in order. */
  readonly options: readonly string[];
  /** The key of the option that the asker recommends. */
  readonly recommend: string | undefined;
  /** With close and log: who gave the answer. A close needs `decision` with it. */
  readonly madeBy: string | undefined;
  /** With close and log: the decision text. */
  readonly decision: string | undefined;
  /** With add and update: put the request in the group `later`. An add without it uses the group `now`. */
  readonly later: boolean;
  /** With update: move the request to the group `now`. */
  readonly now?: boolean | undefined;
  /** With a close that has a decision: the time of the request text that the answer is for. An empty value counts as given. */
  readonly since?: string | undefined;
  /** With rank: the id of the request that the ranked request goes directly after. An empty value counts as given. */
  readonly after?: string | undefined;
  /** With rank: put the request at the start of the list. */
  readonly first?: boolean | undefined;
  /** With rank: put the request at the end of the list. */
  readonly last?: boolean | undefined;
  /** With doc: remove the doc with exactly this stored text. */
  readonly remove?: boolean | undefined;
  /** With add: all three flags bind the request to the record point of the recipe. */
  readonly item?: string | undefined;
  readonly ref?: string | undefined;
  readonly head?: string | undefined;
}

type LinkFlags = Omit<RequestLink, 'point'>;

type Subcommand = (typeof requestCommands)[keyof typeof requestCommands];

type Action =
  | { readonly kind: typeof requestCommands.add; readonly input: DecisionAskInput; readonly link: LinkFlags | undefined }
  | { readonly kind: typeof requestCommands.list }
  | { readonly kind: typeof requestCommands.close; readonly id: string; readonly settlement: RequestSettlement | undefined }
  | { readonly kind: typeof requestCommands.log; readonly input: DecisionLogInput }
  | { readonly kind: typeof requestCommands.doc; readonly id: string; readonly path: string; readonly remove: boolean }
  | { readonly kind: typeof requestCommands.update; readonly id: string; readonly patch: RequestPatch }
  | { readonly kind: typeof requestCommands.rank; readonly id: string; readonly place: ItemPlace };

const SUBCOMMANDS = Object.values(requestCommands).join(', ');

/**
 * The flags that each subcommand takes, besides the flags that every command takes. A flag of another subcommand is a usage error.
 * Only doc and update change an open request, and rank changes only the order.
 */
const TAKES: Readonly<Record<Subcommand, readonly string[]>> = {
  [requestCommands.add]: [
    flags.title, flags.question, flags.option, flags.recommend, flags.later, flags.kind, flags.field, flags.why, flags.doc,
    flags.item, flags.ref, flags.head,
  ],
  [requestCommands.list]: [],
  [requestCommands.close]: [flags.madeBy, flags.decision, flags.since],
  [requestCommands.log]: [flags.title, flags.madeBy, flags.decision],
  [requestCommands.doc]: [flags.remove],
  [requestCommands.update]: [
    flags.title, flags.question, flags.kind, flags.now, flags.later, flags.option, flags.recommend, flags.why, flags.field,
  ],
  [requestCommands.rank]: [flags.after, flags.first, flags.last],
};

const needsUsage = usageFor(commands.request);

const subcommandOf = (word: string): Subcommand | undefined => Object.values(requestCommands).find((candidate) => candidate === word);

const refuseStrayFlags = (subcommand: Subcommand, options: RequestOptions): CliResult<void> => {
  const given: readonly (readonly [string, boolean])[] = [
    [flags.title, options.title !== undefined],
    [flags.question, options.question !== undefined],
    [flags.option, options.options.length > 0],
    [flags.recommend, options.recommend !== undefined],
    [flags.madeBy, options.madeBy !== undefined],
    [flags.decision, options.decision !== undefined],
    [flags.later, options.later],
    [flags.now, options.now === true],
    [flags.since, options.since !== undefined],
    [flags.after, options.after !== undefined],
    [flags.first, options.first === true],
    [flags.last, options.last === true],
    [flags.remove, options.remove === true],
    [flags.kind, options.kind !== undefined],
    [flags.field, options.fields.length > 0],
    [flags.why, options.whys.length > 0],
    [flags.doc, options.docs.length > 0],
    [flags.item, options.item !== undefined],
    [flags.ref, options.ref !== undefined],
    [flags.head, options.head !== undefined],
  ];
  const stray = given.find(([flag, present]) => present && !TAKES[subcommand].includes(flag));
  return stray === undefined ? ok(undefined) : needsUsage(`the flag ${flagText(stray[0])} is not for ${commandText(`${commands.request} ${subcommand}`)}`);
};

/** Split at the first equals sign, so the field text keeps any later equals signs. */
const parseLabelled = (words: readonly string[]): CliResult<readonly RequestField[]> => {
  const fields: RequestField[] = [];
  for (const word of words) {
    const at = word.indexOf(requestWords.optionSeparator);
    if (at <= 0) return needsUsage(`${flagText(flags.field)} takes LABEL${requestWords.optionSeparator}TEXT, not ${shown(word)}`);
    fields.push({ label: word.slice(0, at), text: word.slice(at + requestWords.optionSeparator.length) });
  }
  return ok(fields);
};

/** Option and why flags split at the first equals sign. A reason names one option, and recommend marks one option. */
const parseOptions = (words: readonly string[], recommend: string | undefined, whys: readonly string[]): CliResult<readonly DecisionOption[]> => {
  const options: DecisionOption[] = [];
  for (const word of words) {
    const at = word.indexOf(requestWords.optionSeparator);
    if (at <= 0) return needsUsage(`${flagText(flags.option)} takes KEY${requestWords.optionSeparator}TEXT, not ${shown(word)}`);
    const key = word.slice(0, at);
    options.push({ key, text: word.slice(at + requestWords.optionSeparator.length), ...(key === recommend ? { rec: true } : {}) });
  }
  if (recommend !== undefined && !options.some((option) => option.key === recommend)) {
    return needsUsage(`${flagText(flags.recommend)} names ${shown(recommend)}, and no ${flagText(flags.option)} has that key`);
  }
  const reasons = new Map<string, string>();
  for (const word of whys) {
    const at = word.indexOf(requestWords.optionSeparator);
    if (at <= 0) return needsUsage(`${flagText(flags.why)} takes KEY${requestWords.optionSeparator}TEXT, not ${shown(word)}`);
    const key = word.slice(0, at);
    if (!options.some((option) => option.key === key)) {
      return needsUsage(`${flagText(flags.why)} names ${shown(key)}, and no ${flagText(flags.option)} has that key`);
    }
    if (reasons.has(key)) return needsUsage(`${flagText(flags.why)} names ${shown(key)} twice`);
    reasons.set(key, word.slice(at + requestWords.optionSeparator.length));
  }
  return ok(options.map((option) => {
    const why = reasons.get(option.key);
    return why === undefined ? option : { ...option, why };
  }));
};

const parseLinkFlags = (options: RequestOptions): CliResult<LinkFlags | undefined> => {
  const { item, ref, head } = options;
  if (item === undefined && ref === undefined && head === undefined) return ok(undefined);
  if (item === undefined || ref === undefined || head === undefined) {
    return needsUsage(`${flagText(flags.item)}, ${flagText(flags.ref)} and ${flagText(flags.head)} go together`);
  }
  const valid = checkItemId(item);
  return valid.ok ? ok({ item: valid.value, ref, head }) : valid;
};

/** The settlement of a close: a decision with its optional name and pin, or none for a close with no answer. */
const parseSettlement = ({ madeBy, decision, since }: RequestOptions): CliResult<RequestSettlement | undefined> => {
  if (decision === undefined) {
    if (madeBy !== undefined) return needsUsage(`${flagText(flags.madeBy)} needs ${flagText(flags.decision)} TEXT`);
    return since === undefined ? ok(undefined) : needsUsage(`${flagText(flags.since)} needs ${flagText(flags.decision)} TEXT`);
  }
  return ok({ decision, ...(madeBy === undefined ? {} : { givenBy: madeBy }), ...(since === undefined ? {} : { since }) });
};

const UPDATE_FLAGS = [flags.title, flags.question, flags.kind, flags.now, flags.later, flags.option, flags.field].map(flagText).join(', ');

/** The new parts of an update. A list flag replaces its whole list, so a recommended key and a reason need their option in this call. */
const parsePatch = (options: RequestOptions): CliResult<RequestPatch> => {
  if (options.now === true && options.later) return needsUsage(`${flagText(flags.now)} and ${flagText(flags.later)} do not go together`);
  const choices = parseOptions(options.options, options.recommend, options.whys);
  if (!choices.ok) return choices;
  const fields = parseLabelled(options.fields);
  if (!fields.ok) return fields;
  const patch: RequestPatch = {
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.question === undefined ? {} : { question: options.question }),
    ...(options.kind === undefined ? {} : { kind: options.kind }),
    ...(options.now === true ? { group: requestGroups.now } : {}),
    ...(options.later ? { group: requestGroups.later } : {}),
    ...(choices.value.length === 0 ? {} : { options: choices.value }),
    ...(fields.value.length === 0 ? {} : { fields: fields.value }),
  };
  return Object.keys(patch).length === 0 ? needsUsage(`${requestCommands.update} needs one or more of ${UPDATE_FLAGS}`) : ok(patch);
};

const PLACE_FLAGS = `${flagText(flags.after)}, ${flagText(flags.first)} and ${flagText(flags.last)}`;

/** The one place of a rank. The connector checks the id of the target after the check of the tracker kind. */
const parsePlace = (options: RequestOptions): CliResult<ItemPlace> => {
  const places: readonly ItemPlace[] = [
    ...(options.after === undefined ? [] : [{ after: options.after }]),
    ...(options.first === true ? [{ edge: flags.first }] : []),
    ...(options.last === true ? [{ edge: flags.last }] : []),
  ];
  const [place, ...more] = places;
  if (place === undefined) return needsUsage(`${requestCommands.rank} needs one of ${PLACE_FLAGS}`);
  return more.length === 0 ? ok(place) : needsUsage(`${requestCommands.rank} takes one of ${PLACE_FLAGS}, not more than one`);
};

/** Check the words and the flags. A usage error (exit 2) from here comes before the node is found and before any lock. */
const parseAction = (options: RequestOptions): CliResult<Action> => {
  const [word, ...args] = options.words;
  if (word === undefined) return needsUsage(`${commandText(commands.request)} needs a subcommand: ${SUBCOMMANDS}`);
  const subcommand = subcommandOf(word);
  if (subcommand === undefined) return needsUsage(`unknown subcommand ${shown(word)}. The subcommands are: ${SUBCOMMANDS}`);
  const stray = refuseStrayFlags(subcommand, options);
  if (!stray.ok) return stray;
  switch (subcommand) {
    case requestCommands.add: {
      if (args.length > 0) return needsUsage(`${subcommand} takes no argument: the board gives the number`);
      if (options.title === undefined) return needsUsage(`${subcommand} needs ${flagText(flags.title)} TEXT`);
      if (options.question === undefined) return needsUsage(`${subcommand} needs ${flagText(flags.question)} TEXT`);
      if (options.options.length === 0 && options.kind !== requestKinds.information) {
        return needsUsage(`${subcommand} needs at least one ${flagText(flags.option)} KEY${requestWords.optionSeparator}TEXT`);
      }
      const parsed = parseOptions(options.options, options.recommend, options.whys);
      if (!parsed.ok) return parsed;
      const link = parseLinkFlags(options);
      if (!link.ok) return link;
      const fields = parseLabelled(options.fields);
      if (!fields.ok) return fields;
      const group = options.later ? requestGroups.later : requestGroups.now;
      return ok({ kind: subcommand, link: link.value, input: {
        title: options.title, question: options.question, options: parsed.value, group,
        ...(options.kind === undefined ? {} : { kind: options.kind }),
        fields: fields.value, docs: options.docs,
      } });
    }
    case requestCommands.list: {
      return args.length > 0 ? needsUsage(`${subcommand} takes no argument`) : ok({ kind: subcommand });
    }
    case requestCommands.close: {
      const [id, ...rest] = args;
      if (id === undefined || rest.length > 0) return needsUsage(`${subcommand} takes one argument: the id of a ${requestWords.request}`);
      const settlement = parseSettlement(options);
      return settlement.ok ? ok({ kind: subcommand, id, settlement: settlement.value }) : settlement;
    }
    case requestCommands.log: {
      if (args.length > 0) return needsUsage(`${subcommand} takes no argument: the board gives the number`);
      if (options.title === undefined) return needsUsage(`${subcommand} needs ${flagText(flags.title)} TEXT`);
      const { title, madeBy, decision } = options;
      if (decision === undefined) return needsUsage(`${subcommand} needs ${flagText(flags.decision)} TEXT`);
      return ok({ kind: subcommand, input: { title, decision, ...(madeBy === undefined ? {} : { givenBy: madeBy }) } });
    }
    case requestCommands.doc: {
      const [id, path, ...rest] = args;
      if (id === undefined || path === undefined || rest.length > 0) return needsUsage(`${subcommand} takes two arguments: ID and the text of a doc`);
      return ok({ kind: subcommand, id, path, remove: options.remove === true });
    }
    case requestCommands.update: {
      const [id, ...rest] = args;
      if (id === undefined || rest.length > 0) return needsUsage(`${subcommand} takes one argument: the id of a ${requestWords.request}`);
      const patch = parsePatch(options);
      return patch.ok ? ok({ kind: subcommand, id, patch: patch.value }) : patch;
    }
    case requestCommands.rank: {
      const [id, ...rest] = args;
      if (id === undefined || rest.length > 0) return needsUsage(`${subcommand} takes one argument: the id of a ${requestWords.request}`);
      const place = parsePlace(options);
      return place.ok ? ok({ kind: subcommand, id, place: place.value }) : place;
    }
    default: {
      const unreachable: never = subcommand;
      return unreachable;
    }
  }
};

const textLine = (line: string): OutLine => ({ level: 'text', text: line });

const answer = (line: string, json: JsonDoc): CommandOutput => ({ lines: [textLine(line)], json, warnings: [], failed: false });

/** The id of a request, then its title when it has one. */
const withTitle = (id: string, title: string | null): string => (title === null ? displayLine(id) : `${displayLine(id)}: ${displayLine(title, requestWords.maxCellChars)}`);

const addAnswer = (id: string, input: DecisionAskInput): CommandOutput =>
  answer(`Added ${withTitle(id, input.title.trim())}`, { schema: schemaIds.request, action: requestCommands.add, id, title: input.title.trim() });

/** The answer with the real file name of each folder link. A machine path goes to the text output only, so the JSON does not change. */
const withDocFiles = async (deps: Deps, board: OpenBoard, output: CommandOutput, docs: readonly string[]): Promise<CommandOutput> => {
  const places = await docPlacesOf(deps, board.home, board.config.core.doc_folders ?? {}, docs);
  return { ...output, lines: [...output.lines, ...places.filter(({ found }) => found).map(({ place }) => textLine(`File: ${place}`))] };
};

/** The typed text of a remove is a lookup value and can be a bad stored text, so no output repeats it. */
const docRemovedAnswer = (id: string, changed: boolean): CommandOutput =>
  answer(changed ? `Removed a doc from ${displayLine(id)}.` : 'No change.', {
    schema: schemaIds.request, action: requestCommands.doc, id, [flags.remove]: true, changed,
  });

/** The end of the line of a recorded decision: who gave it, or that no one stated it. */
const givenByNote = (givenBy: string | undefined): string => ` (${decideReadLabels.givenBy}: ${givenBy === undefined ? notStated : displayLine(givenBy.trim())})`;

const givenByResultOf = (givenBy: string | undefined) => ({ [decisionLogKeys.givenBy]: givenBy?.trim() ?? null });

const closeAnswer = ({ id, title }: RequestClosed, settlement: RequestSettlement | undefined): CommandOutput =>
  answer(`Closed ${withTitle(id, title)}${settlement === undefined ? '' : givenByNote(settlement.givenBy)}`, {
    schema: schemaIds.request, action: requestCommands.close, id, title, ...givenByResultOf(settlement?.givenBy),
  });

const logAnswer = (id: string, { title, givenBy }: DecisionLogInput): CommandOutput =>
  answer(`Logged ${withTitle(id, title.trim())}${givenByNote(givenBy)}`, {
    schema: schemaIds.request, action: requestCommands.log, id, title: title.trim(), ...givenByResultOf(givenBy),
  });

const updateAnswer = ({ id, title, changedAt, changed }: RequestUpdated): CommandOutput =>
  answer(`${changed ? 'Updated' : 'No change to'} ${withTitle(id, title)}`, {
    schema: schemaIds.request, action: requestCommands.update, id, title, [requestRowKeys.changedAt]: changedAt, changed,
  });

/** The line and the document have the form of `item rank`: `after` is the id of the target, or null for an edge. */
const rankAnswer = ({ id, place, changed }: ItemRanked): CommandOutput => {
  const after = 'after' in place ? place.after : null;
  const word = 'after' in place ? flags.after : place.edge;
  const where = after === null ? word : `${word} ${displayLine(after)}`;
  return answer(`${displayLine(id)} ${requestCommands.rank}: ${where}${changed ? '' : ' (no change)'}`, {
    schema: schemaIds.request, action: requestCommands.rank, id, after, place: word, changed,
  });
};

export const requestRowsOf = (requests: readonly BoardRequest[]) => requests.map(({ id, title, options, openedAt, group, kind, question, changedAt }) => ({
  id,
  title,
  options,
  [requestRowKeys.openedAt]: openedAt,
  [requestRowKeys.group]: group,
  [requestRowKeys.kind]: kind,
  [requestRowKeys.question]: question,
  [requestRowKeys.changedAt]: changedAt,
}));

const listAnswer = (requests: readonly BoardRequest[]): CommandOutput => ({
  lines: requestView(requests),
  json: {
    schema: schemaIds.requestList,
    requests: requestRowsOf(requests),
  },
  warnings: [],
  failed: false,
});

/** Use the recipe rules and the current open items before the connector takes the write lock. */
const resolveLink = async (board: OpenBoard, link: LinkFlags): Promise<CliResult<RequestLink>> => {
  const check = board.config.entry.recordCheck;
  if (check === undefined) return needsUsage(`the ${roles.recipe} has no record check for a linked ${requestWords.request}`);
  const ref = check.parseRef(link.ref);
  if (!ref.ok) return ref;
  const head = check.parseHead(link.head);
  if (!head.ok) return head;
  const items = await board.connector.listItems({ all: false });
  if (!items.ok) return items;
  if (!items.value.some((item) => item.id === link.item)) return needsUsage(`${files.board} has no open item ${shown(link.item)}`);
  return ok({ point: check.point, item: link.item, ref: ref.value, head: head.value });
};

const execute = async (deps: Deps, board: OpenBoard, action: Action): Promise<CliResult<CommandOutput>> => {
  const { connector } = board;
  switch (action.kind) {
    case requestCommands.add: {
      const link = action.link === undefined ? ok(undefined) : await resolveLink(board, action.link);
      if (!link.ok) return link;
      const input = link.value === undefined ? action.input : { ...action.input, link: link.value };
      const id = await connector.askDecision(input);
      return id.ok ? ok(await withDocFiles(deps, board, addAnswer(id.value, input), input.docs ?? [])) : id;
    }
    case requestCommands.list: {
      const requests = await connector.listRequests();
      return requests.ok ? ok(listAnswer(requests.value)) : requests;
    }
    case requestCommands.close: {
      const closed = await connector.closeRequest(action.id, action.settlement);
      return closed.ok ? ok(closeAnswer(closed.value, action.settlement)) : closed;
    }
    case requestCommands.log: {
      const { input } = action;
      const id = await connector.logDecision(input);
      return id.ok ? ok(logAnswer(id.value, input)) : id;
    }
    case requestCommands.doc: {
      const valid = checkRequestId(action.id);
      if (!valid.ok) return valid;
      const done = await connector.linkRequestDoc({ id: action.id, path: action.path, remove: action.remove });
      if (!done.ok) return done;
      if (action.remove) return ok(docRemovedAnswer(action.id, done.value));
      const linked = answer(`${done.value ? 'Linked' : 'Already linked'} ${visibleLine(action.path)} to ${displayLine(action.id)}.`, {
        schema: schemaIds.request, action: requestCommands.doc, id: action.id, path: action.path, changed: done.value,
      });
      return ok(await withDocFiles(deps, board, linked, [action.path]));
    }
    case requestCommands.update: {
      const updated = await connector.updateRequest(action.id, action.patch);
      return updated.ok ? ok(updateAnswer(updated.value)) : updated;
    }
    case requestCommands.rank: {
      const ranked = await connector.rankRequest(action.id, action.place);
      return ranked.ok ? ok(rankAnswer(ranked.value)) : ranked;
    }
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
};

/**
 * `request`: add a request, list the open requests, close one with no answer or with a decision, or log a decision that
 * no request asked for. The doc action adds a doc to an open request or removes one, the update action corrects its other parts, and the rank
 * action changes only the order. The words and flags are checked first (exit 2).
 * Then the node is found and the connector runs the action.
 * Each write is one state commit through the connector. A repeated doc link, a remove of a doc that is not there, an update with the stored values and a rank to the same
 * place make none. The connector refuses hosted tracker writes.
 * The number of a new request or of a logged decision is one more than the highest number in the waiting file
 * and in the decision log, found under the lock.
 */
export const runRequest = async (deps: Deps, options: RequestOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const action = parseAction(options);
  if (!action.ok) return action;
  const board = await openBoard(deps, options.home, registry, commands.request);
  if (!board.ok) return board;
  return execute(deps, board.value, action.value);
};
