import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { failure, safetyRefusal, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, removedByDisplay } from '../cli/output.js';
import type { BoardConfig } from '../config/schema.js';
import { isPlainPath } from '../core/git.js';
import { dotRuleReason, localConfigReason, type NameCompare, type PlaceRule } from '../core/place-rule.js';
import { projectFolderKey } from '../core/project-path.js';
import { ok, type Err } from '../core/result.js';
import { allOn, isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { isRecord } from '../migrate/inspect.js';
import {
  approvalLinkLabels,
  boardIds,
  boardKeys,
  boardLimits,
  boardTextLimits,
  commandLines,
  commands,
  commandText,
  decisionKeys,
  decisionLogKeys,
  files,
  flags,
  flagText,
  guardIds,
  markLimits,
  maxBoardNumber,
  maxEchoChars,
  optionKeys,
  places,
  queueLimits,
  relayedMarker,
  requestDeciders,
  requestGroups,
  requestFieldKeys,
  requestKinds,
  requestRowKeys,
  requestWords,
  roles,
  trackLimits,
  waitingKeys,
  workerFieldGuard,
  type CommandText,
} from '../names.js';
import type { CheckedRecord, RecipeBoard } from '../recipes/entry.js';
import type {
  BoardItem,
  DecisionAskInput,
  DecisionLogInput,
  FieldValues,
  ItemAddInput,
  ItemMove,
  ItemMoved,
  ItemNote,
  ItemPatch,
  ItemPlace,
  ItemRanked,
  ItemResultPatch,
  QueueRowInput,
  QueueRowSet,
  RequestClosed,
  RequestDecider,
  RequestGroup,
  RequestKind,
  RequestField,
  RequestLink,
  RequestPatch,
  RequestSettlement,
  RequestUpdated,
  TrackAddInput,
} from './contract.js';
import { checkRequestFields, declaredFields, itemTarget, parentFieldOf, parentIdOf, resolveFields, rowTarget, type FieldInput } from './fields.js';
import { linkEntryOf, type DocEntry } from './doc-entry.js';
import type { DocCommand } from './doc-folders.js';
import type { BoardDoc, DecisionLogDoc, WaitingDoc, WaitingItem } from './files.js';
import { isReservedFreeForm } from './free-request.js';
import { checkIssues, issuesAfter, resultAfter, type IssueChanges } from './item-data.js';
import { rowItemsOf, rowNameOf, rowReleaseGroupOf } from './queue.js';
import { boardJsonText } from './json.js';
import { approvalLinkRemedy, hasNoInformationOptions, linkOfFields, optionKeysOf, requestEntryRemedy, requestPartLimitIssue, requestTitleOf, requestVersionOf, type RequestLinkRules } from './requests.js';
import { checkGateHeld, checkGateMove, firstStageOf, requireSettableStage, requireStage, stagesOf } from './stages.js';
import { epicOf, findEpic } from './epics.js';
import { storedTimeOf } from './stored-time.js';
import { holdsBreak, lineIssue, shown, visibleLineIssue } from './text.js';
import { trackIdIssue, trackNameIssue } from './tracks.js';

/**
 * The rules of a board write, as pure steps. A `check` step looks at the input alone, so a command runs it before it takes the lock:
 * a usage error never waits for the lock. An `In` step edits a file that was read under the lock. It gives the new top object of the
 * file, built from a copy of the top object that was read, so every key that the core does not own stays with its value and its place.
 * A step that changes nothing gives no top object, and the caller leaves the text of the file as it is.
 */

type Stored = Readonly<Record<string, unknown>>;

/** The setup that the rules read: the stage data of the recipe and the `board` block of the config. */
export interface BoardSetup {
  readonly recipe: RecipeBoard;
  readonly config: BoardConfig | undefined;
}

/** The result of an edit: the new top object, or null when the file stays as it is, and a value for the caller. */
export interface Edit<T> {
  readonly top: Stored | null;
  readonly value: T;
}

const NO_STATES = 'the setup declares no item states, so it can not add, move or close an item; see the sample setup in examples/';

const requireState = (setup: BoardSetup, state: string | undefined): CliResult<string> => {
  const states = setup.config?.states ?? [];
  const first = states[0];
  if (first === undefined) return usageError(NO_STATES);
  if (state === undefined) return ok(first);
  return states.includes(state) ? ok(state) : usageError(`unknown state ${shown(state)}; the states are: ${states.join(', ')}`);
};

const lineOf = (what: string, text: string, max: number): CliResult<string> => {
  const issue = lineIssue(text, max);
  return issue === null ? ok(text.trim()) : usageError(`the ${what} ${issue}`);
};

const optionalLineOf = (what: string, text: string | undefined, max: number): CliResult<string | undefined> =>
  text === undefined ? ok(undefined) : lineOf(what, text, max);

/** One line as `lineOf` checks it, and a view shows it whole: a character that the display removes is refused (exit 2). */
const shownLineOf = (what: string, text: string, max: number): CliResult<string> => {
  const line = lineOf(what, text, max);
  if (!line.ok) return line;
  return removedByDisplay(line.value) ? usageError(`the ${what} holds a character that the screen does not show`) : line;
};

const optionalShownLineOf = (what: string, text: string | undefined, max: number): CliResult<string | undefined> =>
  text === undefined ? ok(undefined) : shownLineOf(what, text, max);

export const checkNoteText = (what: string, text: string): CliResult<string> => {
  const line = shownLineOf(what, text, boardTextLimits.maxNoteChars);
  if (!line.ok || line.value === text) return line;
  // Trim must not hide a line break or an invisible character at either end.
  const issue = visibleLineIssue(text);
  return issue === null ? line : usageError(`the ${what} ${issue}`);
};

export const checkMessageLine = (message: string): CliResult<void> =>
  visibleLineIssue(message) === null ? ok(undefined) : failure('the item commit subject is not one visible line');

/** The fields of the contract as the typed text that `resolveFields` checks. */
const inputsOf = (fields: FieldValues | undefined): FieldInput[] =>
  Object.entries(fields ?? {}).map(([name, value]) => ({ name, value: String(value) }));

const itemFieldsOf = (setup: BoardSetup, input: ItemAddInput | ItemPatch): CliResult<FieldInput[]> => {
  const fields = inputsOf(input.fields);
  if (input.parent === undefined) return ok(fields);
  const field = parentFieldOf(setup.config);
  if (field === undefined) return usageError('the setup declares no parent field');
  return ok([...fields, { name: field.name, value: input.parent }]);
};

/** An item id of the form `B-n`. The form check comes first, because the id goes into the text of a commit. */
export const checkItemId = (id: string): CliResult<string> =>
  boardIds.item.test(id) ? ok(id) : usageError(`${shown(id)} is not an item id; an item id looks like B-12`);

// The input of a write, checked before the lock.

export interface NewItem {
  readonly id: string | undefined;
  readonly title: string;
  readonly text: string | undefined;
  readonly track: string | undefined;
  readonly epic: string | undefined;
  readonly status: string;
  readonly stage: string | null;
  /** The stage list of the recipe at the add. It is empty for a recipe with no list, and the item then stores no `stages` key. */
  readonly stages: readonly string[];
  readonly issues: IssueChanges;
  readonly fields: FieldValues;
  readonly parent: string | undefined;
}

/**
 * Check the ID, state and fields of a new item. If there is no state flag, use the first state of the setup.
 * Keep the first stage of the recipe and a copy of its stage list.
 */
export const checkNewItem = (setup: BoardSetup, input: ItemAddInput): CliResult<NewItem> => {
  if (input.id !== undefined && !boardIds.chosenItem.test(input.id)) {
    return usageError(`${flagText(flags.id)} takes B-1 to B-999999 with no leading zero`);
  }
  const status = requireState(setup, input.state);
  if (!status.ok) return status;
  const title = lineOf('title', input.title, boardTextLimits.maxTitleChars);
  if (!title.ok) return title;
  const text = optionalLineOf('text', input.text, boardTextLimits.maxTextChars);
  if (!text.ok) return text;
  const inputs = itemFieldsOf(setup, input);
  if (!inputs.ok) return inputs;
  const fields = resolveFields(setup.config, itemTarget, inputs.value, { complete: true });
  if (!fields.ok) return fields;
  const issues = checkIssues(input.issues);
  if (!issues.ok) return issues;
  return ok({
    id: input.id,
    issues: issues.value,
    title: title.value,
    text: text.value,
    track: input.track,
    epic: input.epic,
    status: status.value,
    stage: firstStageOf(setup.recipe),
    stages: [...stagesOf(setup.recipe)],
    fields: fields.value,
    parent: parentIdOf(setup.config, fields.value),
  });
};

export interface ItemChanges {
  readonly title: string | undefined;
  readonly text: string | undefined;
  readonly track: string | undefined;
  readonly epic: string | undefined;
  readonly issues: IssueChanges;
  readonly fields: FieldValues;
  readonly parent: string | undefined;
  readonly clear: readonly string[];
  readonly state: string | undefined;
  readonly stage: string | undefined;
  /** Defer an empty worker value until the locked read can give the correct remedy. */
  readonly emptyWorker: Err<CliError> | undefined;
}

export const hasItemMove = (changes: ItemChanges): boolean => changes.state !== undefined || changes.stage !== undefined;

type CheckItemText = (what: string, text: string) => CliResult<void>;

const clearKeysOf = (
  setup: BoardSetup, patch: ItemPatch, inputs: readonly FieldInput[], checkText: CheckItemText,
): CliResult<readonly string[]> => {
  const declared = declaredFields(setup.config, itemTarget);
  const core = [boardKeys.epic, boardKeys.track];
  const keys = new Set<string>();
  for (const name of patch.clear ?? []) {
    const safe = checkText('field name to clear', name);
    if (!safe.ok) return safe;
    const field = declared.find((entry) => entry.name === name);
    const key = core.find((entry) => entry === name) ?? field?.name;
    if (key === undefined) return usageError('the name to clear is not an optional item field, epic or track');
    if (field?.required === true) return usageError(`can not clear the required field ${key}`);
    if ((key === boardKeys.epic && patch.epic !== undefined) || (key === boardKeys.track && patch.track !== undefined) ||
        inputs.some((input) => input.name === key)) {
      return usageError(`can not clear and set ${key} in one update`);
    }
    keys.add(key);
  }
  return ok([...keys]);
};

/** Check the parts of an item update that do not need a board read. */
export const checkPatch = (setup: BoardSetup, id: string, patch: ItemPatch, checkText: CheckItemText): CliResult<ItemChanges> => {
  const workerField = setup.config?.worker_field;
  if (workerField !== undefined && patch.clear?.includes(workerField)) {
    return usageError(`can not clear the ${roles.worker} field`, workerFieldGuard.remedy(id));
  }
  const title = optionalLineOf('title', patch.title, boardTextLimits.maxTitleChars);
  if (!title.ok) return title;
  const text = optionalLineOf('text', patch.text, boardTextLimits.maxTextChars);
  if (!text.ok) return text;
  const given = itemFieldsOf(setup, patch);
  if (!given.ok) return given;
  const inputs = given.value;
  const clear = clearKeysOf(setup, patch, inputs, checkText);
  if (!clear.ok) return clear;
  for (const [what, value] of [[flags.state, patch.state], [flags.stage, patch.stage]] as const) {
    if (value === undefined) continue;
    const safe = checkText(what, value);
    if (!safe.ok) return safe;
  }
  const emptied = inputs.filter((input) => input.name === workerField && input.value === '');
  const held = emptied.length === 1 && inputs.filter((input) => input.name === workerField).length === 1;
  const fields = resolveFields(setup.config, itemTarget, held ? inputs.filter((input) => !emptied.includes(input)) : inputs, { complete: false });
  if (!fields.ok) return fields;
  const issues = checkIssues(patch.issues, patch.removeIssues);
  if (!issues.ok) return issues;
  const refusal = held ? resolveFields(setup.config, itemTarget, emptied, { complete: false }) : undefined;
  return ok({
    issues: issues.value,
    title: title.value,
    text: text.value,
    track: patch.track,
    epic: patch.epic,
    fields: fields.value,
    parent: parentIdOf(setup.config, fields.value),
    clear: clear.value,
    state: patch.state,
    stage: patch.stage,
    emptyWorker: refusal === undefined || refusal.ok ? undefined : refusal,
  });
};

/**
 * A move to a state of the setup, or to a stage that a command may set (a stage that only a flow sets is a usage error while the guard
 * of board edits is on in `guards`). The key is the key of the item that the move sets: its status, or its stage.
 */
export type CheckedMove =
  | { readonly key: typeof boardKeys.status; readonly value: string }
  | { readonly key: typeof boardKeys.stage; readonly value: string; readonly board: RecipeBoard; readonly since?: string | undefined };

const isStageMove = (move: ItemMove) => 'stage' in move;

export const hasMovePin = (move: ItemMove): boolean => isStageMove(move) && move.since !== undefined;

export const checkMove = (setup: BoardSetup, move: ItemMove, guards: GuardValues = allOn): CliResult<CheckedMove> => {
  if (isStageMove(move)) {
    const stage = requireSettableStage(setup.recipe, move.stage, guards);
    return stage.ok ? ok({ key: boardKeys.stage, value: stage.value, board: setup.recipe, since: move.since }) : stage;
  }
  const state = requireState(setup, move.state);
  return state.ok ? ok({ key: boardKeys.status, value: state.value }) : state;
};

/**
 * The input check of a rank, before the lock: a target id has the form of an item id, and an item does not go after itself. The
 * check of the subject id is the caller's. No guard setting covers these checks.
 */
export const checkRankPlace = (id: string, place: ItemPlace): CliResult<ItemPlace> => checkPlaceOf(commands.item, checkItemId, id, place);

/** The same check for a rank of an open request. */
export const checkRequestPlace = (id: string, place: ItemPlace): CliResult<ItemPlace> =>
  checkPlaceOf(requestWords.request, checkRequestId, id, place);

const checkPlaceOf = (what: string, checkId: (id: string) => CliResult<string>, id: string, place: ItemPlace): CliResult<ItemPlace> => {
  if (!('after' in place)) return ok(place);
  const target = checkId(place.after);
  if (!target.ok) return target;
  return place.after === id
    ? usageError(
        `the ${what} ${shown(id)} can not go after itself`,
        `Give the id of another ${what} to ${flagText(flags.after)}, or use ${flagText(flags.first)} or ${flagText(flags.last)}.`,
      )
    : ok(place);
};

/** The closed state of the setup. */
export const checkClose = (setup: BoardSetup): CliResult<string> => {
  const closed = setup.config?.closed;
  return closed === undefined
    ? usageError('the setup names no closed state, so it can not close an item; see the sample setup in examples/')
    : ok(closed);
};

export const checkTrackName = (name: string): CliResult<void> => {
  const issue = trackNameIssue(name);
  return issue === null ? ok(undefined) : usageError(`the track name is not valid: ${issue}`);
};

export const checkNewTrack = (input: TrackAddInput): CliResult<TrackAddInput> => {
  const idIssue = trackIdIssue(input.id);
  if (idIssue !== null) return usageError(`the track id ${shown(input.id)} is not valid: ${idIssue}`);
  const name = checkTrackName(input.name);
  return name.ok ? ok(input) : name;
};

export interface CheckedDecision {
  readonly title: string;
  readonly question: string;
  /** The options as the waiting file stores them. */
  readonly options: readonly Stored[];
  readonly group: RequestGroup;
  readonly kind: RequestKind;
  readonly fields: readonly RequestField[];
  readonly docs: readonly string[];
}

const optionOf = (option: DecisionAskInput['options'][number]): CliResult<Stored> => {
  if (!boardLimits.tokenPattern.test(option.key)) {
    return usageError(
      `the option key ${shown(option.key)} is not a token: 1 to ${boardLimits.maxTokenChars} letters, digits, dots, underscores or hyphens`,
    );
  }
  const text = shownLineOf(`text of option ${option.key}`, option.text, boardTextLimits.maxOptionChars);
  if (!text.ok) return text;
  const why = optionalShownLineOf(`${optionKeys.why} of option ${option.key}`, option.why, boardTextLimits.maxWhyChars);
  if (!why.ok) return why;
  return ok({
    [optionKeys.key]: option.key,
    [optionKeys.text]: text.value,
    ...(option.rec === true ? { [optionKeys.rec]: true } : {}),
    ...(why.value === undefined ? {} : { [optionKeys.why]: why.value }),
  });
};

const requestKindOf = (value: string | undefined): CliResult<RequestKind> => {
  const kind = value ?? requestKinds.decision;
  switch (kind) {
    case requestKinds.decision:
    case requestKinds.command:
    case requestKinds.information:
      return ok(kind);
    default:
      return usageError(`unknown ${requestWords.kind} ${shown(kind)}; the kinds are: ${Object.values(requestKinds).join(', ')}`);
  }
};

const LINK_LABELS: ReadonlySet<string> = new Set(Object.values(approvalLinkLabels));

const requestFieldsOf = (input: readonly RequestField[], link: RequestLink | undefined): CliResult<readonly RequestField[]> => {
  const linkFields: readonly RequestField[] = link === undefined ? [] : [
    { label: approvalLinkLabels.point, text: link.point },
    { label: approvalLinkLabels.item, text: link.item },
    { label: approvalLinkLabels.ref, text: link.ref },
    { label: approvalLinkLabels.head, text: link.head },
  ];
  if (input.length + linkFields.length > boardTextLimits.maxRequestFields) {
    return usageError(`a ${requestWords.request} holds at most ${boardTextLimits.maxRequestFields} fields`);
  }
  const labels = new Set<string>();
  const fields: RequestField[] = [];
  for (const [index, field] of [...linkFields, ...input].entries()) {
    const label = shownLineOf(`field ${requestFieldKeys.label}`, field.label, boardTextLimits.maxFieldLabelChars);
    if (!label.ok) return label;
    if (index >= linkFields.length && LINK_LABELS.has(label.value.toLowerCase())) {
      return usageError(`the field label ${shown(label.value)} is reserved for a ${requestWords.request} link`);
    }
    if (labels.has(label.value)) return usageError(`the field label ${shown(label.value)} is used twice`);
    const text = shownLineOf(`field ${requestFieldKeys.text}`, field.text, boardTextLimits.maxFieldTextChars);
    if (!text.ok) return text;
    labels.add(label.value);
    fields.push({ label: label.value, text: text.value });
  }
  return ok(fields);
};

/** The form of each doc of a request, for a new list and for a stored list. The connector checks the place and the file of a new link. */
const requestDocsOf = (input: readonly string[]): CliResult<readonly string[]> => {
  if (input.length > boardTextLimits.maxRequestDocs) return usageError(`a ${requestWords.request} holds at most ${boardTextLimits.maxRequestDocs} docs`);
  const paths = new Set<string>();
  for (const path of input) {
    const checked = checkStoredDoc(path, commandLines.requestAdd);
    if (!checked.ok) return checked;
    if (paths.has(path)) return usageError(checked.value.kind === 'web' ? 'a web address is used twice' : `the doc path ${shown(path)} is used twice`);
    paths.add(path);
  }
  return ok([...paths]);
};

const requestTitleText = (title: string): CliResult<string> => shownLineOf(decisionKeys.title, title, boardTextLimits.maxTitleChars);

const requestQuestionText = (question: string): CliResult<string> =>
  holdsBreak(question.trim())
    ? failure(`cannot write ${files.waiting}: the question holds a line break, a control character or a mark of text direction`)
    : shownLineOf(decisionKeys.question, question, boardTextLimits.maxQuestionChars);

const OPTION_COUNT = `a decision needs 1 to ${boardTextLimits.maxOptions} options`;

/** The options as the waiting file stores them. The kind decides if an empty list is valid. */
const requestOptionsOf = (options: DecisionAskInput['options']): CliResult<readonly Stored[]> => {
  if (options.length > boardTextLimits.maxOptions) return usageError(OPTION_COUNT);
  const keys = new Set<string>();
  const stored: Stored[] = [];
  for (const option of options) {
    if (keys.has(option.key)) return usageError(`the option key ${shown(option.key)} is used twice`);
    keys.add(option.key);
    const record = optionOf(option);
    if (!record.ok) return record;
    stored.push(record.value);
  }
  return options.filter((option) => option.rec === true).length > 1 ? usageError('only one option can be the recommended one') : ok(stored);
};

/**
 * A request has a one-line title, a one-line question and 1 to 9 options. An information request can have no options.
 * A line break in the question is a failure (exit 1) that names the waiting file. The other faults are usage errors (exit 2).
 */
export const checkDecision = (input: DecisionAskInput): CliResult<CheckedDecision> => {
  const kind = requestKindOf(input.kind);
  if (!kind.ok) return kind;
  const fields = requestFieldsOf(input.fields ?? [], input.link);
  if (!fields.ok) return fields;
  const docs = requestDocsOf(input.docs ?? []);
  if (!docs.ok) return docs;
  const title = requestTitleText(input.title);
  if (!title.ok) return title;
  const question = requestQuestionText(input.question);
  if (!question.ok) return question;
  if (input.options.length === 0 && kind.value !== requestKinds.information) return usageError(OPTION_COUNT);
  const options = requestOptionsOf(input.options);
  if (!options.ok) return options;
  return ok({
    title: title.value, question: question.value, options: options.value, group: input.group ?? requestGroups.now,
    kind: kind.value, fields: fields.value, docs: docs.value,
  });
};

/** The checked new parts of an open request, each under its key of the waiting file and in the form that the file stores. */
export type CheckedRequestPatch = Readonly<Partial<Omit<CheckedDecision, typeof decisionKeys.docs>>>;

/** The rules of a new request for each given part alone. The rules that need the other parts run under the lock. */
export const checkRequestPatch = (patch: RequestPatch): CliResult<CheckedRequestPatch> => {
  if (Object.values(patch).every((value) => value === undefined)) return usageError(`an update of a ${requestWords.request} needs a new value`);
  const kind = patch.kind === undefined ? ok(undefined) : requestKindOf(patch.kind);
  if (!kind.ok) return kind;
  const fields = patch.fields === undefined ? ok(undefined) : requestFieldsOf(patch.fields, undefined);
  if (!fields.ok) return fields;
  const title = patch.title === undefined ? ok(undefined) : requestTitleText(patch.title);
  if (!title.ok) return title;
  const question = patch.question === undefined ? ok(undefined) : requestQuestionText(patch.question);
  if (!question.ok) return question;
  const options = patch.options === undefined ? ok(undefined) : requestOptionsOf(patch.options);
  if (!options.ok) return options;
  return ok({
    ...(title.value === undefined ? {} : { title: title.value }),
    ...(question.value === undefined ? {} : { question: question.value }),
    ...(kind.value === undefined ? {} : { kind: kind.value }),
    ...(patch.group === undefined ? {} : { group: patch.group }),
    ...(options.value === undefined ? {} : { options: options.value }),
    ...(fields.value === undefined ? {} : { fields: fields.value }),
  });
};

/**
 * Why a path can not be linked. A `form` fault is a path that is no plain path of the factory folder (a usage error, exit 2). A
 * `place` fault is a plain path that the place rule refuses (a security stop, exit 4). The reason is a phrase for a message
 * ("the path ... <reason>"). It holds no more of the path than one part, cut to the width of an echo.
 */
export interface DocPathIssue {
  readonly kind: 'form' | 'place';
  readonly reason: string;
}

/** The doc place rule compares a name with a fixed name in any letter case, on every platform. */
const sameDocName: NameCompare = (a, b) => projectFolderKey(a) === projectFolderKey(b);

/** The place rule of a doc path: the names start at the top of the factory folder, with no exception for the orders folder. */
const docPlaceRule: PlaceRule = { atFactoryTop: true, ordersException: false, sameName: sameDocName };

const plainPathFault = (path: string): string | null => {
  if (path === '') return 'is empty';
  if (visibleLineIssue(path) !== null) return 'holds a line break, a control character, a hidden character or a mark of text direction';
  if (path.length > boardTextLimits.maxDocPathChars) return `is longer than ${boardTextLimits.maxDocPathChars} characters`;
  if (path.includes('\\')) return 'holds a backslash';
  return isPlainPath(path) ? null : `is not a plain relative path inside the ${places.folder}`;
};

/**
 * The one name check of the doc rule, or null for a path that passes. It reads the path text and no file. The write (`checkDocPath`)
 * and every view of a stored path call it, so they agree on each path. The checks run in this order: a plain path with no hidden
 * character, then the place rule. The place rule refuses the local config at the top of the factory folder, in any letter case, and
 * a part that starts with a dot. It has no exception for the orders folder. The dot part of the place rule follows the guard of board
 * edits in `guards`. The plain path check runs with every value, because it keeps a doc inside the factory folder and bounds the text
 * of a path. The refusal of the local config runs with every value too, because that file holds the owner prefix and a doc link can
 * show it to a worker.
 */
export const docPathIssue = (path: string, guards: GuardValues = allOn): DocPathIssue | null => {
  const fault = plainPathFault(path);
  if (fault !== null) return { kind: 'form', reason: fault };
  const names = path.split('/');
  const place = localConfigReason(names, docPlaceRule) ?? (isGuardOn(guards, guardIds.boardEdits) ? dotRuleReason(names, docPlaceRule) : null);
  return place === null ? null : { kind: 'place', reason: `is refused: ${displayLine(place, maxEchoChars)}` };
};

export const checkDocPath = (path: string, again: CommandText, guards: GuardValues = allOn): CliResult<string> => {
  const issue = docPathIssue(path, guards);
  if (issue === null) return ok(path);
  const message = `the path ${shown(path)} ${issue.reason}`;
  return issue.kind === 'form'
    ? usageError(message)
    : safetyRefusal(
        message,
        `Link a file whose path has no part that starts with a dot. Do not link the ${files.localConfig} of the ${places.folder}. Then run "${commandText(again)}" again with that file.`,
      );
};

/** Read a typed doc entry without opening a page or a file: a web link, a folder link or a path of the factory folder. */
export const docEntryOf = (text: string, guards: GuardValues = allOn, command: DocCommand = commandLines.itemDoc): CliResult<DocEntry> => {
  const link = linkEntryOf(text, command);
  if (link !== null) return link;
  const path = checkDocPath(text, command, guards);
  return path.ok ? ok({ kind: 'factory-path', text }) : path;
};

/**
 * The form of a doc that a request can hold. A plain factory path passes first, because an old request can hold a file name with a
 * colon, such as `guide:plan.md`. The check reads the text only, with every guard on, so it needs no config and gives one answer.
 */
export const checkStoredDoc = (text: string, command: DocCommand): CliResult<DocEntry> =>
  docPathIssue(text) === null ? ok({ kind: 'factory-path', text }) : docEntryOf(text, allOn, command);

/** A request id of the form `D-n`. The form check comes first, because the id goes into the text of a commit. */
export const checkRequestId = (id: string): CliResult<string> =>
  boardIds.request.test(id) ? ok(id) : usageError(`${shown(id)} is not a ${requestWords.request} id; a ${requestWords.request} id looks like D-12`);

/** The row of a queue write after its input check: the optional parts are as the person gave them. */
export interface CheckedRow {
  readonly name: string;
  readonly items: readonly string[] | undefined;
  readonly note: string | undefined;
  readonly releaseGroup: string | undefined;
  readonly fields: FieldValues;
  readonly position: number | undefined;
}

const rowItemsIssue = (items: readonly string[]): CliResult<void> => {
  if (items.length > queueLimits.maxRowItems) return usageError(`a row of the queue holds at most ${queueLimits.maxRowItems} items`);
  const seen = new Set<string>();
  for (const id of items) {
    const valid = checkItemId(id);
    if (!valid.ok) return valid;
    if (seen.has(id)) return usageError(`the item ${id} is named twice`);
    seen.add(id);
  }
  return ok(undefined);
};

/**
 * A queue write: a one-line name and note, a release group of one clean line, item ids of the form `B-n` with no repeat, owner fields
 * of the row that the setup declares, and a position from 1. Whether the items are on the board, and whether a field is required,
 * depend on the board and wait for the edit under the lock.
 */
export const checkQueueRow = (setup: BoardSetup, input: QueueRowInput): CliResult<CheckedRow> => {
  const name = lineOf(boardKeys.name, input.name, boardTextLimits.maxTitleChars);
  if (!name.ok) return name;
  const note = optionalLineOf(boardKeys.note, input.note, boardTextLimits.maxTextChars);
  if (!note.ok) return note;
  const releaseGroup = optionalShownLineOf(boardKeys.releaseGroup, input.releaseGroup, boardTextLimits.maxReleaseGroupChars);
  if (!releaseGroup.ok) return releaseGroup;
  if (input.items !== undefined) {
    const items = rowItemsIssue(input.items);
    if (!items.ok) return items;
  }
  const fields = resolveFields(setup.config, rowTarget, inputsOf(input.fields), { complete: false });
  if (!fields.ok) return fields;
  if (input.position !== undefined && !(Number.isInteger(input.position) && input.position >= 1)) {
    return usageError('the position is a whole number from 1');
  }
  return ok({ name: name.value, items: input.items, note: note.value, releaseGroup: releaseGroup.value, fields: fields.value, position: input.position });
};

// The edits of a file that was read under the lock.

export const itemAt = (doc: BoardDoc, id: string): CliResult<BoardItem> => {
  const found = doc.items.find((candidate) => candidate.id === id);
  return found === undefined ? usageError(`${files.board} has no item ${shown(id)}`) : ok(found);
};

const checkParentIn = (doc: BoardDoc, id: string, parent: string | undefined): CliResult<void> => {
  if (parent === undefined) return ok(undefined);
  if (parent === id) return usageError('the parent must not name the item itself');
  const found = itemAt(doc, parent);
  return found.ok ? ok(undefined) : found;
};

/** A track id of the board, else a usage error (exit 2) that lists the track ids. */
const trackIn = (doc: BoardDoc, id: string) => doc.tracks.find((candidate) => candidate.id === id);

const knownTracks = (doc: BoardDoc): string =>
  doc.tracks.length === 0 ? 'the board has no tracks' : `the tracks are: ${doc.tracks.map((entry) => entry.id).join(', ')}`;

export const requireTrack = (doc: BoardDoc, track: string): CliResult<string> =>
  trackIn(doc, track) === undefined ? usageError(`unknown track ${shown(track)}; ${knownTracks(doc)}`) : ok(track);

/** The id after the highest number among the ids, for the prefix `B-` or `D-`. The ids passed their form check, so each ends in digits. */
const highestNumberOf = (prefix: 'B-' | 'D-', ids: readonly (string | null)[]): number =>
  ids.reduce((top, id) => (id === null ? top : Math.max(top, Number(id.slice(prefix.length)))), 0);

const nextId = (prefix: 'B-' | 'D-', ids: readonly (string | null)[], chosen?: string): CliResult<string> => {
  const highest = highestNumberOf(prefix, ids);
  if (chosen !== undefined) {
    return Number(chosen.slice(prefix.length)) > highest ? ok(chosen)
      : usageError(`choose a number higher than the highest item ID, ${prefix}${highest}`);
  }
  return highest >= maxBoardNumber ? failure(`the numbers of the ids ${prefix}n are used up`) : ok(`${prefix}${highest + 1}`);
};

const listAt = (top: Stored, key: string): readonly unknown[] => {
  const list = top[key];
  return Array.isArray(list) ? list : [];
};

/** The record with the given keys set. A key that the record has keeps its place, and a new key goes to the end. */
const withKeys = (record: Stored, entries: readonly (readonly [string, unknown])[]): { readonly record: Stored; readonly changed: boolean } => ({
  record: { ...record, ...Object.fromEntries(entries) },
  changed: entries.some(([key, value]) => !Object.hasOwn(record, key) || record[key] !== value),
});

const withItems = (doc: BoardDoc, items: readonly unknown[]): Stored => ({ ...doc.top, [boardKeys.items]: items });

/** Before the first epic record, keep the free text rules. With records, require an exact id. */
const epicValueIn = (doc: BoardDoc, value: string | undefined): CliResult<string | undefined> => {
  if (value === undefined || doc.epics.length === 0) return optionalShownLineOf(boardKeys.epic, value, boardTextLimits.maxEpicChars);
  const epic = findEpic(doc, value);
  return epic.ok ? ok(epic.value.id) : epic;
};

/** The top object with the record of one item replaced. */
const withItem = (doc: BoardDoc, id: string, record: Stored): Stored =>
  withItems(doc, doc.items.map((item) => (item.id === id ? record : item.record)));

/**
 * Add the item and return its ID. A chosen number must exceed the highest board number.
 * With no chosen number, use the next one. If the recipe has stages, store its stage list and the exact time of the add.
 */
export const addItemIn = (doc: BoardDoc, item: NewItem, at: string): CliResult<Edit<string>> => {
  if (item.track !== undefined) {
    const track = requireTrack(doc, item.track);
    if (!track.ok) return track;
  }
  const epic = epicValueIn(doc, item.epic);
  if (!epic.ok) return epic;
  const id = nextId('B-', doc.items.map((entry) => entry.id), item.id);
  if (!id.ok) return id;
  const parent = checkParentIn(doc, id.value, item.parent);
  if (!parent.ok) return parent;
  const entries: [string, unknown][] = [
    [boardKeys.id, id.value],
    [boardKeys.title, item.title],
    [boardKeys.status, item.status],
  ];
  if (item.stage !== null) entries.push([boardKeys.stage, item.stage], [boardKeys.stageAt, at]);
  if (item.stages.length > 0) entries.push([boardKeys.stages, item.stages]);
  if (item.track !== undefined) entries.push([boardKeys.track, item.track]);
  if (item.text !== undefined) entries.push([boardKeys.text, item.text]);
  if (epic.value !== undefined) entries.push([boardKeys.epic, epic.value]);
  const issues = issuesAfter(undefined, item.issues);
  if (!issues.ok) return issues;
  if (issues.value !== undefined) entries.push([boardKeys.issues, issues.value]);
  entries.push(...Object.entries(item.fields));
  return ok({ top: withItems(doc, [...doc.items.map((entry) => entry.record), Object.fromEntries(entries)]), value: id.value });
};

/**
 * Apply field changes to the record from the locked read. Only unassign removes a worker.
 * With the board guard off, a replacement keeps the mark of the former worker.
 */
const changeItemFields = (
  doc: BoardDoc,
  item: BoardItem,
  changes: ItemChanges,
  workerField: string | undefined,
  guards: GuardValues,
): CliResult<Stored | null> => {
  const { id, record } = item;
  const hasWorker = workerField !== undefined && Object.hasOwn(record, workerField);
  const worker = hasWorker ? record[workerField] : undefined;
  const replacesWorker = hasWorker && Object.hasOwn(changes.fields, workerField) && changes.fields[workerField] !== worker;
  if (hasWorker && (replacesWorker || changes.emptyWorker !== undefined) && isGuardOn(guards, guardIds.boardEdits)) {
    return usageError(workerFieldGuard.message(id), workerFieldGuard.remedy(id));
  }
  if (changes.emptyWorker !== undefined) return changes.emptyWorker;
  const parent = checkParentIn(doc, id, changes.parent);
  if (!parent.ok) return parent;
  if (changes.track !== undefined) {
    const track = requireTrack(doc, changes.track);
    if (!track.ok) return track;
  }
  const marked = replacesWorker && typeof worker === 'string' ? markFormerWorker(record, id, worker, commandLines.itemUpdate) : ok(record);
  if (!marked.ok) return marked;
  const entries: [string, unknown][] = [];
  if (changes.title !== undefined) entries.push([boardKeys.title, changes.title]);
  if (changes.track !== undefined) entries.push([boardKeys.track, changes.track]);
  if (changes.text !== undefined) entries.push([boardKeys.text, changes.text]);
  if (changes.epic !== undefined && changes.epic !== epicOf(item)) {
    const epic = epicValueIn(doc, changes.epic);
    if (!epic.ok) return epic;
    if (epic.value !== undefined) entries.push([boardKeys.epic, epic.value]);
  }
  const issues = issuesAfter(item, changes.issues);
  if (!issues.ok) return issues;
  if (issues.value !== undefined && issues.value !== null) entries.push([boardKeys.issues, issues.value]);
  entries.push(...Object.entries(changes.fields));
  const next = withKeys(marked.value, entries);
  const clear = issues.value === null ? [...changes.clear, boardKeys.issues] : changes.clear;
  const remove = new Set(clear.filter((key) => Object.hasOwn(next.record, key)));
  if (remove.size > 0) return ok(Object.fromEntries(Object.entries(next.record).filter(([key]) => !remove.has(key))));
  return ok(next.changed ? next.record : null);
};

/** Set one part of a record. Only a stage change sets a new stage time. */
const moveItemRecord = (item: BoardItem, move: CheckedMove, at: string): CliResult<{
  readonly record: Stored | null; readonly moved: ItemMoved;
}> => {
  const { id, status, stage, record } = item;
  if (move.key === boardKeys.stage) {
    const gate = checkGateMove(move.board, stage, move.value, move.since, record[boardKeys.stageAt]);
    if (!gate.ok) return gate;
  }
  const from = move.key === boardKeys.status ? status : stage;
  const moved: ItemMoved = { id, from, to: move.value, changed: from !== move.value };
  if (!moved.changed) return ok({ record: null, moved });
  const entries: (readonly [string, unknown])[] = [[move.key, move.value]];
  if (move.key === boardKeys.stage) entries.push([boardKeys.stageAt, at]);
  return ok({ record: withKeys(record, entries).record, moved });
};

/** Apply fields, state and stage to one locked record. A refusal discards all changes. */
export const changeItemIn = (
  doc: BoardDoc, id: string, changes: ItemChanges, setup: BoardSetup, at: string, guards: GuardValues = allOn,
): CliResult<Edit<string>> => {
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const fields = changeItemFields(doc, found.value, changes, setup.config?.worker_field, guards);
  if (!fields.ok) return fields;
  const moves: readonly ItemMove[] = [
    ...(changes.state === undefined ? [] : [{ state: changes.state }]),
    ...(changes.stage === undefined ? [] : [{ stage: changes.stage }]),
  ];
  let record = fields.value;
  for (const move of moves) {
    const checked = checkMove(setup, move, guards);
    if (!checked.ok) return checked;
    const next = moveItemRecord({ ...found.value, record: record ?? found.value.record }, checked.value, at);
    if (!next.ok) return next;
    record = next.value.record ?? record;
  }
  return ok({ top: record === null ? null : withItem(doc, id, record), value: id });
};

export const moveItemIn = (doc: BoardDoc, id: string, move: CheckedMove, at: string): CliResult<Edit<ItemMoved>> => {
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const next = moveItemRecord(found.value, move, at);
  if (!next.ok) return next;
  const { record, moved } = next.value;
  return ok({ top: record === null ? null : withItem(doc, id, record), value: moved });
};

/**
 * The remedy of a rank that names an item that is not on the board. The JSON of the board view lists the id of each open item, also
 * of an item with no track. The text of `item list` shows only the stage counts of a track that has more than one item.
 */
const RANK_LIST_REMEDY = `Run "${commandText(commands.board)} ${flagText(flags.json)}" to see the ids of the open items.`;

/** An open item of the board, else a usage error (exit 2). A setup with no closed state has no closed item. */
const openItemAt = (doc: BoardDoc, id: string, closed: string | undefined): CliResult<BoardItem> => {
  const found = doc.items.find((candidate) => candidate.id === id);
  if (found === undefined) return usageError(`${files.board} has no item ${shown(id)}`, RANK_LIST_REMEDY);
  if (closed === undefined || found.status !== closed) return ok(found);
  return usageError(
    `the item ${shown(id)} is closed, and a rank takes only open items`,
    `Run "${commandText(commandLines.itemMove)} ${found.id} ${flagText(flags.state)} STATE" to open the item first.`,
  );
};

/** The index in `others`, the list without the subject, where the subject goes. An `after` target must be an open item. */
const rankIndexIn = (doc: BoardDoc, others: readonly BoardItem[], place: ItemPlace, closed: string | undefined): CliResult<number> => {
  if (!('after' in place)) return ok(place.edge === flags.first ? 0 : others.length);
  const target = openItemAt(doc, place.after, closed);
  if (!target.ok) return target;
  const index = others.indexOf(target.value);
  // `checkRankPlace` refuses a target that is the subject, so the target is among the others. Fail closed if it is not.
  return index < 0 ? failure(`the item ${shown(place.after)} is not among the other items of ${files.board}`) : ok(index + 1);
};

/**
 * The check of a new board order: the same number of items, the same ids, and each record of the new list is the same object as a
 * record of the old list, so no record is rebuilt, changed, lost or doubled. A mismatch is a failure (exit 1), and nothing is
 * written. No guard setting covers this check.
 */
export const checkSameItems = (
  before: readonly WaitingItem[], after: readonly WaitingItem[], what: string = boardKeys.items, file: string = files.board,
): CliResult<void> => {
  const records = new Set(before.map((item) => item.record));
  const ids = new Set(before.map((item) => item.id));
  const kept =
    after.length === before.length &&
    new Set(after.map((item) => item.record)).size === records.size &&
    new Set(after.map((item) => item.id)).size === ids.size &&
    after.every((item) => records.has(item.record) && ids.has(item.id));
  return kept ? ok(undefined) : failure(`the new order of the ${what} in ${file} does not keep the same ${what}, so the rank writes nothing`);
};

/**
 * Move one open item to a new place in the board order. The subject comes out of the list first. `after` then puts it directly
 * after the target in the list without the subject, the first edge puts it at the start of the whole list, and the last edge at
 * its end: `[S, T, C]` with S after T gives `[T, S, C]`. The new list holds the same `BoardItem` objects, so no record is rebuilt
 * and no key is set. The checks run on the doc that was read under the lock, in this order: the subject is on the board, the
 * subject is open, the target is on the board, the target is open. A rank that changes no index gives no top object.
 */
export const rankItemIn = (doc: BoardDoc, id: string, place: ItemPlace, closed: string | undefined): CliResult<Edit<ItemRanked>> => {
  const subject = openItemAt(doc, id, closed);
  if (!subject.ok) return subject;
  const others = doc.items.filter((item) => item !== subject.value);
  const at = rankIndexIn(doc, others, place, closed);
  if (!at.ok) return at;
  const next = [...others.slice(0, at.value), subject.value, ...others.slice(at.value)];
  const same = checkSameItems(doc.items, next);
  if (!same.ok) return same;
  const changed = next.some((item, index) => item !== doc.items[index]);
  return ok({ top: changed ? withItems(doc, next.map((item) => item.record)) : null, value: { id, place, changed } });
};

type NoteCommand = typeof commandLines.itemNote | typeof commandLines.itemClose;

const noteCommand = (id: string, command: NoteCommand = commandLines.itemNote): string => {
  const reasonFlag = command === commandLines.itemClose ? ` ${flagText(flags.reason)}` : '';
  return `${commandText(command)} ${id}${reasonFlag} TEXT`;
};

const isItemNote = (entry: unknown): entry is ItemNote =>
  isRecord(entry) && typeof entry[boardKeys.text] === 'string' && typeof entry[boardKeys.noteAt] === 'string';

/** Check the stored list before the append. Keep every key of each earlier entry. */
const withNote = (record: Stored, id: string, note: ItemNote, command: NoteCommand): CliResult<Stored> => {
  const retryNote = noteCommand(id, command);
  const stored = record[boardKeys.notes];
  if (stored !== undefined && !(Array.isArray(stored) && stored.every(isItemNote))) {
    return failure(
      `${files.board}: the "${boardKeys.notes}" of ${id} is not a list of notes with text and time`,
      `Check the item in ${files.board}, then run "${retryNote}" again.`,
    );
  }
  const current: readonly ItemNote[] = stored ?? [];
  if (current.length >= boardTextLimits.maxItemNotes) {
    return usageError(
      `the item ${id} holds ${boardTextLimits.maxItemNotes} notes already, so it takes no more`,
      `Take an old note out of "${boardKeys.notes}" in ${files.board}; the state-repo history keeps its text; then run "${retryNote}" again.`,
    );
  }
  return ok({ ...record, [boardKeys.notes]: [...current, { [boardKeys.text]: note.text, [boardKeys.noteAt]: note.at }] });
};

/** Append a note without a state change. */
export const noteItemIn = (doc: BoardDoc, id: string, note: ItemNote): CliResult<Edit<ItemNote>> => {
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const next = withNote(found.value.record, id, note, commandLines.itemNote);
  return next.ok ? ok({ top: withItem(doc, id, next.value), value: note }) : next;
};

/** Close the item and apply its note and result in one edit. A note still needs an open item. */
export const closeItemIn = (doc: BoardDoc, id: string, close: {
  readonly closed: string;
  readonly reason: string | undefined;
  readonly result: ItemResultPatch | undefined;
  readonly at: string;
  readonly recipe: RecipeBoard;
  readonly guards: GuardValues;
}): CliResult<Edit<string>> => {
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const { record, status } = found.value;
  const { closed, reason, result, at, recipe, guards } = close;
  if (reason !== undefined && status === closed) return usageError(`the item ${id} is closed already`, `Run "${noteCommand(id)}" to add a note.`);
  const noted = reason === undefined ? ok(record)
    : withNote(record, id, { text: reason, at }, commandLines.itemClose);
  if (!noted.ok) return noted;
  const entries: [string, unknown][] = [[boardKeys.status, closed]];
  if (result !== undefined) {
    const applied = resultAfter(found.value, result, at, recipe, guards);
    if (!applied.ok) return applied;
    if (applied.value !== undefined) entries.push([boardKeys.result, applied.value]);
  }
  const next = withKeys(noted.value, entries);
  return ok({ top: next.changed || noted.value !== record ? withItem(doc, id, next.record) : null, value: id });
};

/**
 * The stage and the closed state that a record sets: the stage of the record check must be in the recipe (also one that only a flow
 * sets), and the setup must name a closed state.
 */
export const checkRecordSetup = (
  setup: BoardSetup,
  recordStage: string,
): CliResult<{ readonly stage: string; readonly closed: string }> => {
  const stage = requireStage(setup.recipe, recordStage);
  if (!stage.ok) return stage;
  const closed = checkClose(setup);
  return closed.ok ? ok({ stage: stage.value, closed: closed.value }) : closed;
};

/** The setup check for a record that passed, before the lock: the stage of the record must be in the recipe, and the setup must name a closed state. */
export const checkRecorded = (setup: BoardSetup, checked: CheckedRecord): CliResult<void> => {
  const target = checkRecordSetup(setup, checked.stage);
  return target.ok ? ok(undefined) : target;
};

/** The message of the commit that records a passed check: the item, the stage and the summary of the check. */
export const recordMessage = (id: string, checked: CheckedRecord): string =>
  `chore: record item ${id} as ${checked.stage} (${checked.summary})`;

/** The worker field of the setup, else a usage error (exit 2): without a worker field no item has a worker to take off. */
export const checkWorkerField = (setup: BoardSetup): CliResult<string> => {
  const field = setup.config?.worker_field;
  return field === undefined ? usageError(`the setup names no ${roles.worker} field, so no item has a ${roles.worker}`) : ok(field);
};

/** The queue rows without the item. A row that lists it loses it, and a row that becomes empty goes. Every other row stays as it is. */
const queueWithout = (doc: BoardDoc, id: string): { readonly rows: readonly Stored[]; readonly changed: boolean } => {
  const rows: Stored[] = [];
  let changed = false;
  for (const row of doc.queue) {
    const listed = rowItemsOf(row);
    if (!listed.includes(id)) {
      rows.push(row);
      continue;
    }
    changed = true;
    const left = listed.filter((entry) => entry !== id);
    if (left.length > 0) rows.push({ ...row, [boardKeys.items]: left });
  }
  return { rows, changed };
};

/** Give the reason for a head conflict, or null. If the item already has this head, do not check other items. */
export const headConflictIn = (items: readonly Pick<BoardItem, typeof boardKeys.id | 'record'>[], id: string, head: string): string | null => {
  const record = items.find((item) => item.id === id)?.record;
  if (record !== undefined) {
    if (record[boardKeys.mergedPrHead] === head) return null;
    if (Object.hasOwn(record, boardKeys.mergedPrHead)) return `${id} records another head already`;
  }
  const holder = items.find((other) => other.id !== id && other.record[boardKeys.mergedPrHead] === head);
  return holder === undefined ? null : `the item ${holder.id} records the head of this check already`;
};

/**
 * Record a passed check in the item and the queue, in one top object. The item gets the stage of the check (any listed stage, also
 * one that only a flow sets), the closed state and the head of the check. The id leaves each queue row that lists it.
 * When the board changes, an item with no result gets the stage, reference and time as its result. A stored result stays as it is.
 *
 * `workerName` is the worker that the check bound to the item (null for none). The item must still hold exactly that worker in the
 * worker field, else the check read another item than the one that is on the board now: exit 1, nothing changes. An item that
 * records another head is exit 1 too, and so is an item whose check gives a head that another item records already: a later guard
 * trusts the recorded head, so one head belongs to one item. This test reads the board under the lock, so it holds against a race.
 * An item that holds the stage, the state and the head already, and that no queue row lists, is a rerun: the edit gives no top object.
 * A rerun of an item that records the head is not tested against the other items, so it stays a success.
 *
 * The item gets `at`, the exact time of the record, as the time of its stage (`boardKeys.stageAt`) only when the stored stage differs
 * from the stage of the check. An item that holds the stage already keeps its stored time, so a rerun changes nothing.
 */
export const recordCheckedIn = (
  doc: BoardDoc,
  setup: BoardSetup,
  id: string,
  checked: CheckedRecord,
  workerName: string | null,
  at: string,
): CliResult<Edit<boolean>> => {
  const target = checkRecordSetup(setup, checked.stage);
  if (!target.ok) return target;
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const { record, stage } = found.value;
  const gate = checkGateHeld(setup.recipe, stage);
  if (!gate.ok) return gate;
  const workerField = setup.config?.worker_field;
  const holds = workerField !== undefined && Object.hasOwn(record, workerField) ? record[workerField] : null;
  if (holds !== workerName) {
    return failure(
      `the ${roles.worker} field of ${id} changed after the check`,
      `Run "${commandText(commandLines.itemRecord)} ${id} ${flagText(flags.ref)} ${displayLine(checked.ref, maxEchoChars)}" again.`,
    );
  }
  const conflict = headConflictIn(doc.items, id, checked.head);
  if (conflict !== null) {
    if (Object.hasOwn(record, boardKeys.mergedPrHead)) return failure(conflict);
    return failure(
      conflict,
      `Check the item and the reference, then run "${commandText(commandLines.itemRecord)} ${id} ${flagText(flags.ref)} ${displayLine(checked.ref, maxEchoChars)}" again.`,
    );
  }
  const entries: (readonly [string, unknown])[] = [
    [boardKeys.status, target.value.closed],
    [boardKeys.stage, target.value.stage],
    [boardKeys.mergedPrHead, checked.head],
  ];
  if (record[boardKeys.stage] !== target.value.stage) entries.push([boardKeys.stageAt, at]);
  const next = withKeys(record, entries);
  const queue = queueWithout(doc, id);
  if (!next.changed && !queue.changed) return ok({ top: null, value: false });
  const updated = Object.hasOwn(record, boardKeys.result) ? next.record : {
    ...next.record, [boardKeys.result]: { kind: checked.stage, ref: checked.ref, at },
  };
  const top = withItem(doc, id, updated);
  return ok({ top: queue.changed ? { ...top, [doc.queueKey]: queue.rows } : top, value: true });
};

/**
 * The former workers of an item, else a failure (exit 1) when the stored value is not a list of text. The remedy of the failure
 * names the command that the caller ran (a name from `commandLines`) and the words that follow it, so the person can run it again.
 */
export const formerWorkersOf = (record: Stored, id: string, command: string, rest: string): CliResult<readonly string[]> => {
  const stored = record[boardKeys.unassignedFrom];
  if (stored === undefined) return ok([]);
  if (Array.isArray(stored) && stored.every((entry): entry is string => typeof entry === 'string')) return ok(stored);
  return failure(
    `${files.board}: the "${boardKeys.unassignedFrom}" of ${id} is not a list of text`,
    `Check the item in ${files.board}, then run "${commandText(command)}${rest}" again.`,
  );
};

/** Add the worker to the list once, if the list holds text and has room. */
const markFormerWorker = (record: Stored, id: string, worker: string, command: string): CliResult<Stored> => {
  const former = formerWorkersOf(record, id, command, ` ${id}`);
  if (!former.ok) return former;
  if (former.value.includes(worker)) return ok(record);
  if (former.value.length >= markLimits.maxFormerWorkers) {
    return usageError(
      `the item ${id} names ${markLimits.maxFormerWorkers} former ${roles.worker}s already, so it takes no more`,
      `Take a former ${roles.worker} out of the "${boardKeys.unassignedFrom}" of the item in ${files.board}, then run "${commandText(command)} ${id}" again.`,
    );
  }
  return ok({ ...record, [boardKeys.unassignedFrom]: [...former.value, worker] });
};

/**
 * Take the worker off an item: delete the worker key and add the worker to the list of former workers of the item, once. The state,
 * the stage and every other key stay. A worker field that does not hold text is a usage error (exit 2), and so is a list of former
 * workers that is full and does not name the worker (`markLimits.maxFormerWorkers`): the edit then stops, so the worker field
 * stays guarded. A stored list that is not a list of text is a failure (exit 1). The value is the former worker.
 */
export const unassignIn = (doc: BoardDoc, id: string, workerField: string): CliResult<Edit<string>> => {
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const { record } = found.value;
  const again = `${commandText(commandLines.itemUnassign)} ${id}`;
  if (!Object.hasOwn(record, workerField)) return usageError(`the item ${id} has no ${roles.worker} to take off`);
  const worker = record[workerField];
  if (typeof worker !== 'string') {
    return usageError(`the ${roles.worker} field of ${id} does not hold text`, `Check the item in ${files.board}, then run "${again}" again.`);
  }
  const marked = markFormerWorker(record, id, worker, commandLines.itemUnassign);
  if (!marked.ok) return marked;
  const without = Object.fromEntries(Object.entries(marked.value).filter(([key]) => key !== workerField));
  return ok({ top: withItem(doc, id, without), value: worker });
};

/**
 * Add a path to the `docs` of an item. A path that the item has stays once. A new path is a usage error (exit 2) when the item holds
 * `boardTextLimits.maxItemDocs` paths already; a longer list that a hand edit made is read as it is. The value is true when the
 * path is new, and false when the item had it and the file stays as it is.
 */
export const linkDocIn = (doc: BoardDoc, id: string, path: string, remove = false): CliResult<Edit<boolean>> => {
  const found = itemAt(doc, id);
  if (!found.ok) return found;
  const docs = found.value.record[boardKeys.docs];
  if (docs !== undefined && !(Array.isArray(docs) && docs.every((entry) => typeof entry === 'string'))) {
    return failure(`${files.board}: the "${boardKeys.docs}" of ${id} is not a list of text`);
  }
  const current: readonly unknown[] = docs ?? [];
  if (current.includes(path) !== remove) return ok({ top: null, value: false });
  if (!remove && current.length >= boardTextLimits.maxItemDocs) {
    return usageError(
      `the item ${id} holds ${boardTextLimits.maxItemDocs} docs already, so it takes no more`,
      `Run "${commandText(commandLines.itemDoc)} ${id} TEXT ${flagText(flags.remove)}" with the exact stored text to remove one doc.`,
    );
  }
  const next = remove ? current.filter((entry) => entry !== path) : [...current, path];
  const record: Record<string, unknown> = { ...found.value.record, [boardKeys.docs]: next };
  if (next.length === 0) delete record[boardKeys.docs];
  return ok({ top: withItem(doc, id, record), value: true });
};

/**
 * Add a track at the end of the list. The first track creates the `tracks` key at the end of the file. A track id that exists, and a
 * 31st track, are usage errors (exit 2). The value is the id.
 */
export const addTrackIn = (doc: BoardDoc, track: TrackAddInput): CliResult<Edit<string>> => {
  if (doc.tracks.some((entry) => entry.id === track.id)) return usageError(`the track ${track.id} exists already`);
  if (doc.tracks.length >= trackLimits.maxTracks) return usageError(`the board has at most ${trackLimits.maxTracks} tracks`);
  const stored = { [boardKeys.id]: track.id, [boardKeys.name]: track.name, [boardKeys.roadmap]: track.roadmap };
  return ok({ top: { ...doc.top, [boardKeys.tracks]: [...listAt(doc.top, boardKeys.tracks), stored] }, value: track.id });
};

export const updateTrackIn = (doc: BoardDoc, id: string, name: string) => {
  const track = trackIn(doc, id);
  if (track === undefined) return usageError(`unknown track id; ${knownTracks(doc)}`);
  if (name === track.name) return ok({ top: null, value: { track, changed: false } });
  const list = listAt(doc.top, boardKeys.tracks).map((record) =>
    isRecord(record) && record[boardKeys.id] === id ? { ...record, [boardKeys.name]: name } : record);
  return ok({ top: { ...doc.top, [boardKeys.tracks]: list }, value: { track: { ...track, name }, changed: true } });
};

export const removeTrackIn = (doc: BoardDoc, id: string, closed: string | undefined): CliResult<Edit<string>> => {
  if (trackIn(doc, id) === undefined) return usageError(`unknown track id; ${knownTracks(doc)}`);
  const item = doc.items.find((entry) => entry.track === id && entry.status !== closed);
  if (item !== undefined) return failure(`open item ${item.id} names the track ${id}`);
  const list = listAt(doc.top, boardKeys.tracks).filter((record) => !isRecord(record) || record[boardKeys.id] !== id);
  return ok({ top: { ...doc.top, [boardKeys.tracks]: list }, value: id });
};

/**
 * Add a decision to the waiting file. Its id is the number after the highest `D-n` of the waiting file, of the decision log and of
 * the decision records of the owner (`storeIds`), counted on the texts that were read under the lock. The row holds the time of the
 * add (`at`, an exact `toISOString()` time) and the group. The value is the id.
 */
export const askIn = (
  waiting: WaitingDoc,
  log: DecisionLogDoc,
  decision: CheckedDecision,
  storeIds: readonly string[],
  at: string,
): CliResult<Edit<string> & { readonly top: Stored }> => {
  const id = nextId('D-', [...waiting.items.map((entry) => entry.id), ...log.rows.map((row) => row.id), ...storeIds]);
  if (!id.ok) return id;
  const stored = {
    [waitingKeys.id]: id.value,
    [decisionKeys.title]: decision.title,
    [decisionKeys.question]: decision.question,
    [decisionKeys.options]: decision.options,
    [decisionKeys.openedAt]: at,
    [decisionKeys.group]: decision.group,
    [decisionKeys.kind]: decision.kind,
    ...(decision.fields.length === 0 ? {} : { [decisionKeys.fields]: decision.fields }),
    ...(decision.docs.length === 0 ? {} : { [decisionKeys.docs]: decision.docs }),
  };
  const fits = requestSizeOf(stored);
  if (!fits.ok) return fits;
  return ok({ top: { ...waiting.top, [waitingKeys.items]: [...listAt(waiting.top, waitingKeys.items), stored] }, value: id.value });
};

/** The size of the final entry alone, in board JSON form. */
const requestSizeOf = (record: Stored, existing = false): CliResult<void> => {
  const text = boardJsonText(record);
  if (!text.ok) return text;
  const cap = boardTextLimits.maxRequestBytes;
  if (Buffer.byteLength(text.value, 'utf8') <= cap) return ok(undefined);
  const message = `a ${requestWords.request} holds at most ${cap} bytes in ${files.waiting}`;
  return existing ? failure(message) : usageError(message);
};

const requestAt = (waiting: WaitingDoc, id: string): CliResult<WaitingItem> => {
  const found = waiting.items.find((entry) => entry.id === id);
  return found === undefined ? usageError(`${files.waiting} has no ${requestWords.request} ${shown(id)}`) : ok(found);
};

const requestDocRemoveLine = (id: string): string => `${commandText(commandLines.requestDoc)} ${id} TEXT ${flagText(flags.remove)}`;

/** The waiting file with one changed entry. The other entries stay the same objects. */
const withRequest = (waiting: WaitingDoc, id: string, record: Stored): Stored =>
  ({ ...waiting.top, [waitingKeys.items]: waiting.items.map((entry) => entry.id === id ? record : entry.record) });

/**
 * The entry with the time of a change. The time is later than the time that the entry had, also when the clock (`at`) stands still or
 * goes back, so two versions never have the same time.
 */
const withChangeTime = (id: string, record: Stored, at: string): CliResult<Stored> => {
  const version = requestVersionOf(id, record);
  if (!version.ok) return version;
  const next = version.value === null ? Date.parse(at) : Math.max(Date.parse(at), Date.parse(version.value) + 1);
  const time = storedTimeOf(new Date(next).toISOString());
  return time === null
    ? failure(`cannot write ${files.waiting}: the next time of ${id} is after the year 9999`, requestEntryRemedy(id))
    : ok(withKeys(record, [[decisionKeys.changedAt, time]]).record);
};

/** The stored docs of a request. A value that is not a list of text is a failure, so no command replaces it. */
const storedRequestDocs = (record: Stored, id: string): CliResult<readonly string[]> => {
  const docs = record[decisionKeys.docs];
  if (docs === undefined) return ok([]);
  return Array.isArray(docs) && docs.every((entry) => typeof entry === 'string')
    ? ok(docs)
    : failure(`${files.waiting}: the "${decisionKeys.docs}" of ${id} is not a list of text`);
};

/** Add a doc to an open request and set its change time. A repeat leaves the file text as it is. */
export const linkRequestDocIn = (waiting: WaitingDoc, id: string, path: string, at: string): CliResult<Edit<boolean>> => {
  const entry = requestAt(waiting, id);
  if (!entry.ok) return entry;
  const found = entry.value;
  const partIssue = requestPartLimitIssue(found.record);
  if (partIssue !== null) return failure(`${files.waiting}: ${id}: ${partIssue}`);
  const docs = storedRequestDocs(found.record, id);
  if (!docs.ok) return docs;
  const checked = requestDocsOf(docs.value);
  if (!checked.ok) return failure(`${files.waiting}: the "${decisionKeys.docs}" of ${id} is invalid: ${checked.error.message}`);
  const current = checked.value;
  if (current.includes(path)) return ok({ top: null, value: false });
  if (current.length >= boardTextLimits.maxRequestDocs) {
    return usageError(
      `the ${requestWords.request} ${id} holds ${boardTextLimits.maxRequestDocs} docs already, so it takes no more`,
      `Run "${requestDocRemoveLine(id)}" with the exact stored text to remove one doc.`,
    );
  }
  const storedSize = requestSizeOf(found.record, true);
  if (!storedSize.ok) return storedSize;
  const record = withChangeTime(id, { ...found.record, [decisionKeys.docs]: [...current, path] }, at);
  if (!record.ok) return record;
  const fits = requestSizeOf(record.value);
  if (!fits.ok) return fits;
  return ok({ top: withRequest(waiting, id, record.value), value: true });
};

/**
 * Remove each doc with exactly this stored text and set the change time. It checks no form, no count and no size, so it can take a bad
 * or an old text off any list. The last remove deletes the key. A text that is not there leaves the file text as it is.
 */
export const removeRequestDocIn = (waiting: WaitingDoc, id: string, text: string, at: string): CliResult<Edit<boolean>> => {
  const found = requestAt(waiting, id);
  if (!found.ok) return found;
  const docs = storedRequestDocs(found.value.record, id);
  if (!docs.ok) return docs;
  if (!docs.value.includes(text)) return ok({ top: null, value: false });
  const next = docs.value.filter((entry) => entry !== text);
  const record: Record<string, unknown> = { ...found.value.record, [decisionKeys.docs]: next };
  if (next.length === 0) delete record[decisionKeys.docs];
  const changed = withChangeTime(id, record, at);
  return changed.ok ? ok({ top: withRequest(waiting, id, changed.value), value: true }) : changed;
};

/** The parts of a stored entry that the rules of a new request read. Another key stays in the entry and has no check here. */
const storedRequest = z.object({
  [decisionKeys.title]: z.string(),
  [decisionKeys.question]: z.string(),
  [decisionKeys.options]: z.array(z.object({
    [optionKeys.key]: z.string(), [optionKeys.text]: z.string(), [optionKeys.rec]: z.boolean().optional(), [optionKeys.why]: z.string().optional(),
  })),
  [decisionKeys.group]: z.enum(requestGroups).optional(),
  [decisionKeys.kind]: z.string().optional(),
  [decisionKeys.fields]: z.array(z.object({ [requestFieldKeys.label]: z.string(), [requestFieldKeys.text]: z.string() })).optional(),
  [decisionKeys.docs]: z.array(z.string()).optional(),
});

const isLinkField = (field: unknown): boolean => {
  if (!isRecord(field)) return false;
  const label = field[requestFieldKeys.label];
  return typeof label === 'string' && LINK_LABELS.has(label);
};

/** Run the rules of a new request on a whole entry. The reason names the part, or it is null for a valid entry. */
const requestIssueOf = (record: Stored, link: RequestLink | null): string | null => {
  const parsed = storedRequest.safeParse(record);
  if (!parsed.success) return `the "${String(parsed.error.issues[0]?.path[0])}" has a wrong form`;
  const { fields = [], ...parts } = parsed.data;
  const free = link === null ? fields : fields.filter((field) => !isLinkField(field));
  // A JSON text holds no undefined value, so an optional part is absent or has its type.
  const checked = checkDecision({ ...parts, fields: free, ...(link === null ? {} : { link }) } as DecisionAskInput);
  return checked.ok ? null : checked.error.message;
};

/** The fields of a request that passed `requestIssueOf`, against the fields that the setup declares for a request. */
const ownFieldsIssue = (record: Stored, config: BoardConfig | undefined): CliResult<void> =>
  checkRequestFields(config, (record[decisionKeys.fields] ?? []) as readonly RequestField[]);

/** True for the form that only `dismiss` opens. The view of the owner builds commands from it, so no update makes or changes one. */
const holdsReservedForm = (record: Stored): boolean => {
  const title = record[decisionKeys.title];
  const fields = record[decisionKeys.fields];
  const labels = Array.isArray(fields) ? fields.flatMap((field: unknown) => {
    const label = isRecord(field) ? field[requestFieldKeys.label] : undefined;
    return typeof label === 'string' ? [{ label, text: '' }] : [];
  }) : [];
  return isReservedFreeForm(typeof title === 'string' ? title : '', labels);
};

/**
 * Correct an open request. Each given part replaces the stored part, and every other key keeps its value and its place. The whole new
 * entry must pass the rules of a new request, and the setup rules (`config`) of its own fields. A fault of a part that was not given is a
 * failure (exit 1) that names the part.
 * A linked approval request keeps its kind, its options and its link fields as they are stored. Equal content gives no top object.
 */
export const updateRequestIn = (
  waiting: WaitingDoc, id: string, patch: CheckedRequestPatch, at: string, rules: RequestLinkRules | undefined, config: BoardConfig | undefined,
): CliResult<Edit<RequestUpdated>> => {
  const found = requestAt(waiting, id);
  if (!found.ok) return found;
  const { record } = found.value;
  if (holdsReservedForm(record)) return usageError(`${requestWords.request} ${id} is a ${roles.worker} free ${requestWords.request}, so it does not change`);
  const link = linkOfFields(record[decisionKeys.fields], rules);
  if (!link.ok) return failure(`${requestWords.request} ${shown(id)}: ${link.error.message}`, approvalLinkRemedy);
  if (link.value !== null && (patch.options !== undefined || patch.kind !== undefined)) {
    return usageError(
      `${requestWords.request} ${id} is linked to an approval, so its options and its ${requestWords.kind} do not change`,
      `Close it with "${commandText(commandLines.requestClose)} ${id}" and add a new linked ${requestWords.request} with "${commandText(commandLines.requestAdd)}".`,
    );
  }
  const storedFields = record[decisionKeys.fields];
  const linkFields: readonly unknown[] = link.value !== null && Array.isArray(storedFields) ? storedFields.filter(isLinkField) : [];
  if (patch.fields !== undefined && linkFields.length + patch.fields.length > boardTextLimits.maxRequestFields) {
    return usageError(`a ${requestWords.request} holds at most ${boardTextLimits.maxRequestFields} fields`);
  }
  const storedOptions = record[decisionKeys.options];
  if (
    patch.kind !== undefined && patch.kind !== requestKinds.information && patch.options === undefined &&
    Array.isArray(storedOptions) && storedOptions.length === 0
  ) {
    return usageError(OPTION_COUNT, `Run "${commandText(commandLines.requestUpdate)} ${id} ${flagText(flags.kind)} ${patch.kind} ${flagText(flags.option)} KEY${requestWords.optionSeparator}TEXT" to give the options too.`);
  }
  const given: Stored = { ...patch, ...(patch.fields === undefined ? {} : { [decisionKeys.fields]: [...linkFields, ...patch.fields] }) };
  const edits = Object.entries(given).filter(([key, value]) => !isDeepStrictEqual(record[key], value));
  const next = withKeys(record, edits).record;
  if (holdsReservedForm(next)) {
    return usageError(`the title or field label is reserved for a ${roles.worker} free ${requestWords.request}`);
  }
  const formIssue = requestIssueOf(next, link.value);
  const own = formIssue === null ? ownFieldsIssue(next, config) : ok(undefined);
  if (!own.ok && patch.fields !== undefined) return own;
  const issue = own.ok ? formIssue : own.error.message;
  if (issue !== null) {
    return failure(
      `${files.waiting}: ${id}: ${issue}`,
      `If "${commandText(commandLines.requestUpdate)}" has a flag for this part, give a new value. For a doc, run "${requestDocRemoveLine(id)}" with the exact stored text. If no command changes the part, close the ${requestWords.request} with "${commandText(commandLines.requestClose)} ${id}" and add a new one with "${commandText(commandLines.requestAdd)}".`,
    );
  }
  const title = String(next[decisionKeys.title]);
  if (edits.length === 0) {
    return ok({ top: null, value: { id, title, changedAt: storedTimeOf(record[decisionKeys.changedAt]), changed: false } });
  }
  const changed = withChangeTime(id, next, at);
  if (!changed.ok) return changed;
  const fits = requestSizeOf(changed.value, !requestSizeOf(record).ok);
  if (!fits.ok) return fits;
  return ok({
    top: withRequest(waiting, id, changed.value),
    value: { id, title, changedAt: storedTimeOf(changed.value[decisionKeys.changedAt]), changed: true },
  });
};

/** The new top objects of the waiting file and of the decision log after a close, and the request that the close took off. */
export interface RequestCloseEdit {
  readonly waiting: Stored;
  readonly log: Stored;
  readonly closed: RequestClosed;
}

/**
 * The new top objects of the waiting file and of the decision log when a request leaves the waiting file and a row takes its place at
 * the end of the log. Every other entry of both files stays as it is. A close and an answer of the owner both use it.
 */
export const settleRequestIn = (
  waiting: WaitingDoc,
  log: DecisionLogDoc,
  id: string,
  row: Stored,
): { readonly waiting: Stored; readonly log: Stored } => ({
  waiting: { ...waiting.top, [waitingKeys.items]: waiting.items.filter((entry) => entry.id !== id).map((entry) => entry.record) },
  log: { ...log.top, [decisionLogKeys.rows]: [...listAt(log.top, decisionLogKeys.rows), row] },
});

declare const checkedSettlementMark: unique symbol;

/** A settlement with a known decider and bounded decision text. */
export type CheckedSettlement = RequestSettlement & { readonly [checkedSettlementMark]: true };

const DECIDERS: readonly string[] = Object.values(requestDeciders);

/** True for a value that is a decider of `requestDeciders`. Any other value is not a decider. */
export const isDecider = (value: unknown): value is RequestDecider => typeof value === 'string' && DECIDERS.includes(value);

const NOT_RELAYERS: readonly string[] = [roles.owner, ...DECIDERS];

/**
 * True for a name that a relay can store: a token that is not the owner or a decider in any letter case. The name tells a reader who
 * passed on the answer. It is no check of that person and changes no proof.
 */
export const isRelayerName = (value: unknown): value is string =>
  typeof value === 'string' && boardLimits.tokenPattern.test(value) && !NOT_RELAYERS.includes(value.toLowerCase());

/** Check the name of a new relay. The refusal never repeats the typed name. */
export const checkRelayerName = (name: string): CliResult<void> =>
  isRelayerName(name)
    ? ok(undefined)
    : usageError(`${flagText(flags.relayedBy)} takes a token of at most ${boardLimits.maxTokenChars} letters, digits, dots, hyphens and underscores, and not ${NOT_RELAYERS.slice(0, -1).join(', ')} or ${NOT_RELAYERS.at(-1) ?? ''}`);

/**
 * The checked form of a settlement: the decider is a value of `requestDeciders`, so the owner is never one, and the decision text is
 * limited separately from item text and owner notes. A relayed settlement has the coordinator as its decider, and its text stays
 * exact for a later comparison to an option key. A fault is a usage error (exit 2).
 */
const decisionTextIssue = (text: string): string | null => {
  const { maxDecisionChars, maxDecisionLines } = boardTextLimits;
  if (text.length > maxDecisionChars) return `is longer than ${maxDecisionChars} characters`;
  if (text.includes('\t') || removedByDisplay(text)) return 'holds a control or hidden character';
  if (text.split('\n').length > maxDecisionLines) return `has more than ${maxDecisionLines} lines`;
  return text.trim() === '' ? 'is empty' : null;
};

const settle = (settlement: RequestSettlement): CliResult<CheckedSettlement> => {
  if (!isDecider(settlement.decider)) return usageError(`the decider must be ${DECIDERS.join(' or ')}`);
  if (settlement.relayed === true && settlement.decider !== requestDeciders.coordinator) {
    return usageError(`a relayed answer names the ${requestDeciders.coordinator} as its decider`);
  }
  if (settlement.relayedBy !== undefined) {
    const named = checkRelayerName(settlement.relayedBy);
    if (!named.ok) return named;
  }
  const issue = decisionTextIssue(settlement.decision);
  if (issue !== null) return usageError(`the ${decisionLogKeys.decision} ${issue}`);
  return ok({
    decider: settlement.decider,
    decision: settlement.decision,
    ...(settlement.relayed === true ? {
      relayed: true,
      ...(settlement.relayedBy === undefined ? {} : { relayedBy: settlement.relayedBy }),
      ...(settlement.since === undefined ? {} : { since: settlement.since }),
    } : {}),
  } as CheckedSettlement);
};

/** The settlement of a close, checked before the lock. A close with no settlement stays with none. */
export const checkSettlement = (settlement: RequestSettlement | undefined): CliResult<CheckedSettlement | undefined> =>
  settlement === undefined ? ok(undefined) : settle(settlement);

/** The title and the settlement of a logged decision, checked before the lock. */
export interface CheckedLogEntry {
  readonly title: string;
  readonly settlement: CheckedSettlement;
}

/**
 * A logged decision: a one-line title, and a decision with a decider that is never the owner. A relayed answer also refuses a title
 * with a character that the screen does not show. A fault is a usage error (exit 2).
 */
export const checkLogEntry = (input: DecisionLogInput): CliResult<CheckedLogEntry> => {
  const hidden = input.relayed === true ? visibleLineIssue(input.title) : null;
  if (hidden !== null) return usageError(`the title ${hidden}`);
  const title = lineOf('title', input.title, boardTextLimits.maxTitleChars);
  if (!title.ok) return title;
  const settlement = settle(input);
  return settlement.ok ? ok({ title: title.value, settlement: settlement.value }) : settlement;
};

interface CheckedClose {
  readonly entry: WaitingItem;
  readonly link: RequestLink | null;
  readonly settlement: CheckedSettlement | undefined;
}

const READ_AGAIN = `Run "${commandText(commandLines.requestList)} ${flagText(flags.json)}" and read the ${requestWords.request} again. ` +
  `If the ${roles.owner} answered this text, give its "${requestRowKeys.changedAt}" to ${flagText(flags.since)}, or its "${requestRowKeys.openedAt}" if it never changed.`;

/**
 * A relay passes on an answer to one version of the request. `since` must be the stored time of the text that the owner answered. A
 * request that never changed has one version, so its relay needs no time. Compare the stored text, not a row of the list.
 */
const relayVersionFault = (id: string, record: Stored, since: string | undefined): Err<CliError> | null => {
  if (since === undefined && !Object.hasOwn(record, decisionKeys.changedAt)) return null;
  const version = requestVersionOf(id, record);
  if (!version.ok) return version;
  if (since === undefined) return usageError(`${requestWords.request} ${id} changed after it was added, so a relay needs ${flagText(flags.since)} STAMP`, READ_AGAIN);
  if (version.value === null) return failure(`${requestWords.request} ${id} holds no time`, `Run "${commandText(commandLines.requestClose)} ${id} ${flagText(flags.relayed)} ${flagText(flags.decision)} TEXT" with no ${flagText(flags.since)}.`);
  return version.value === since ? null : failure(`${requestWords.request} ${id} is not the version of ${flagText(flags.since)} ${shown(since)}`, READ_AGAIN);
};

/** Check the stored request under the lock. Only a linked relay needs a point in scope and a stored option key. */
export const checkRequestClose = (
  waiting: WaitingDoc,
  log: DecisionLogDoc,
  id: string,
  settlement: CheckedSettlement | undefined,
  relayScope: readonly string[],
  rules: RequestLinkRules | undefined,
): CliResult<CheckedClose> => {
  const found = waiting.items.find((entry) => entry.id === id);
  if (found === undefined) return usageError(`${files.waiting} has no ${requestWords.request} ${shown(id)}`);
  if (log.rows.some((row) => row.id === id)) return failure(`${files.decisionLog}: the id ${id} is used already`);
  if (settlement !== undefined) {
    const issue = requestPartLimitIssue(found.record);
    if (issue !== null) return usageError(`${requestWords.request} ${id}: ${issue}`);
    if (settlement.relayed === true && hasNoInformationOptions(found.record[decisionKeys.kind], found.record[decisionKeys.options])) {
      return usageError(`${requestWords.request} ${id} has nothing to decide`);
    }
    const versionFault = settlement.relayed === true ? relayVersionFault(id, found.record, settlement.since) : null;
    if (versionFault !== null) return versionFault;
  }
  const link = linkOfFields(found.record[decisionKeys.fields], rules);
  if (!link.ok) return failure(`${requestWords.request} ${shown(id)}: ${link.error.message}`, approvalLinkRemedy);
  if (link.value !== null && settlement?.relayed === true) {
    if (!relayScope.includes(link.value.point)) return usageError(`the approval point of ${id} does not allow a relay`);
    if (!optionKeysOf(found).includes(settlement.decision)) return usageError(`the relayed decision for ${id} must be an option key of the ${requestWords.request}`);
  }
  return ok({ entry: found, link: link.value, settlement });
};

/**
 * Move one open request to a new place in the file order, as `rankItemIn` moves an item. Only the order changes: the new list holds
 * the same entry objects, and no change time is set. A rank that changes no index gives no top object.
 */
export const rankRequestIn = (waiting: WaitingDoc, id: string, place: ItemPlace): CliResult<Edit<ItemRanked>> => {
  const subject = requestAt(waiting, id);
  if (!subject.ok) return subject;
  const target = 'after' in place ? requestAt(waiting, place.after) : ok(null);
  if (!target.ok) return target;
  const others = waiting.items.filter((entry) => entry !== subject.value);
  const last = 'edge' in place && place.edge === flags.last;
  const at = target.value === null ? (last ? others.length : 0) : others.indexOf(target.value) + 1;
  const next = [...others.slice(0, at), subject.value, ...others.slice(at)];
  const same = checkSameItems(waiting.items, next, requestWords.requests, files.waiting);
  if (!same.ok) return same;
  const changed = next.some((entry, index) => entry !== waiting.items[index]);
  return ok({
    top: changed ? { ...waiting.top, [waitingKeys.items]: next.map((entry) => entry.record) } : null,
    value: { id, place, changed },
  });
};

/** The keys of a relay in a row of the log: the fixed marker, and the name of who passed on the answer when it is given. */
const relayKeysOf = (settlement: CheckedSettlement | undefined): Stored =>
  settlement?.relayed === true
    ? {
        [decisionLogKeys.relayed]: relayedMarker,
        ...(settlement.relayedBy === undefined ? {} : { [decisionLogKeys.relayedBy]: settlement.relayedBy }),
      }
    : {};

/** Move the checked request to the log. Copy its link, if present. The row never holds the owner key `by`. */
export const closeRequestIn = (
  waiting: WaitingDoc,
  log: DecisionLogDoc,
  { entry, link, settlement }: CheckedClose,
  date: string,
): RequestCloseEdit => {
  const { id } = entry;
  const title = requestTitleOf(entry);
  const row = {
    [decisionLogKeys.item]: title === null ? id : `${id}: ${title.trim()}`,
    [decisionLogKeys.decision]: settlement?.decision ?? requestWords.closedDecision,
    [decisionLogKeys.date]: date,
    ...(settlement === undefined ? {} : { [decisionLogKeys.decider]: settlement.decider }),
    ...relayKeysOf(settlement),
    ...(link === null ? {} : {
      [decisionLogKeys.point]: link.point,
      [decisionLogKeys.boardItem]: link.item,
      [decisionLogKeys.ref]: link.ref,
      [decisionLogKeys.head]: link.head,
    }),
  };
  return { ...settleRequestIn(waiting, log, id, row), closed: { id, title, decider: settlement?.decider ?? null } };
};

/**
 * Add a row to the decision log for a decision that no request asked for. The id is the number after the highest `D-n` of the waiting
 * file, of the decision log and of the decision records of the owner (`storeIds`), as `askIn` counts. The row holds the id and the
 * title in its `item` text, the decision, the date and the decider, and for a relay the keys of a relay. It holds no owner key, and the
 * waiting file gets no entry. The
 * value is the new id.
 */
export const logDecisionIn = (
  waiting: WaitingDoc,
  log: DecisionLogDoc,
  settlement: CheckedSettlement,
  title: string,
  date: string,
  storeIds: readonly string[],
): CliResult<Edit<string> & { readonly top: Stored }> => {
  const id = nextId('D-', [...waiting.items.map((entry) => entry.id), ...log.rows.map((row) => row.id), ...storeIds]);
  if (!id.ok) return id;
  const row = {
    [decisionLogKeys.item]: `${id.value}: ${title}`,
    [decisionLogKeys.decision]: settlement.decision,
    [decisionLogKeys.date]: date,
    [decisionLogKeys.decider]: settlement.decider,
    ...relayKeysOf(settlement),
  };
  return ok({ top: { ...log.top, [decisionLogKeys.rows]: [...listAt(log.top, decisionLogKeys.rows), row] }, value: id.value });
};

/** True when the stored value is a list that holds exactly these ids, in this order. */
const holdsItems = (stored: unknown, items: readonly string[]): boolean =>
  Array.isArray(stored) && stored.length === items.length && items.every((id, at) => stored[at] === id);

/** A required field of the rows that the new row does not set, or undefined. */
const missingRowField = (setup: BoardSetup, fields: FieldValues): string | undefined =>
  declaredFields(setup.config, rowTarget).find((field) => field.required && !Object.hasOwn(fields, field.name))?.name;

const matchingRows = (doc: BoardDoc, name: string): readonly number[] =>
  doc.queue.flatMap((record, at) => rowNameOf(record) === name ? [at] : []);

export const removeRowIn = (doc: BoardDoc, name: string): CliResult<Edit<string>> => {
  const matches = matchingRows(doc, name);
  if (matches.length > 1) return usageError('the queue has two rows with that exact name');
  const at = matches[0];
  if (at === undefined) return usageError('the queue has no row with that exact name');
  return ok({ top: { ...doc.top, [doc.queueKey]: doc.queue.filter((_, index) => index !== at) }, value: name });
};

/**
 * Add a row to the queue, change a row, or move it. The row is found by its name: a name that no row has makes a new row, and a name
 * that two rows have is a usage error. Every item id must be on the board (a closed item is). A new row needs every required field of
 * the rows, and the queue holds at most `queueLimits.maxRows` rows. A part that is left out stays as it is, and a change keeps every
 * other key of the row, the release flag among them. A row with the values that it has, at the place that it has, changes nothing.
 */
export const setRowIn = (doc: BoardDoc, setup: BoardSetup, row: CheckedRow): CliResult<Edit<QueueRowSet>> => {
  const matches = matchingRows(doc, row.name);
  if (matches.length > 1) return usageError(`the queue has two rows with the name ${shown(row.name)}`);
  const unknown = row.items?.find((id) => !doc.items.some((item) => item.id === id));
  if (unknown !== undefined) return usageError(`${files.board} has no item ${unknown}`);
  const old = matches[0];
  const created = old === undefined;
  if (created) {
    if (doc.queue.length >= queueLimits.maxRows) return usageError(`the queue has at most ${queueLimits.maxRows} rows`);
    const missing = missingRowField(setup, row.fields);
    if (missing !== undefined) return usageError(`the field ${missing} is required`);
  }
  // The places are counted from 1. A new row can go after the last row, and an old row stays in the places of the queue.
  const lastPlace = created ? doc.queue.length + 1 : doc.queue.length;
  if (row.position !== undefined && row.position > lastPlace) return usageError(`the position is 1 to ${lastPlace}`);
  const place = row.position ?? (created ? lastPlace : old + 1);
  const current: Stored = created ? { [boardKeys.name]: row.name } : (doc.queue[old] ?? {});
  const entries: [string, unknown][] = [];
  const itemsChanged = created || (row.items !== undefined && !holdsItems(current[boardKeys.items], row.items));
  if (itemsChanged) entries.push([boardKeys.items, row.items ?? []]);
  if (row.note !== undefined) entries.push([boardKeys.note, row.note]);
  if (row.releaseGroup !== undefined) entries.push([boardKeys.releaseGroup, row.releaseGroup]);
  entries.push(...Object.entries(row.fields));
  const next = withKeys(current, entries);
  const others = created ? doc.queue : doc.queue.filter((_, at) => at !== old);
  const rows = [...others.slice(0, place - 1), next.record, ...others.slice(place - 1)];
  const changed = created || next.changed || place !== old + 1;
  const value: QueueRowSet = {
    name: row.name,
    position: place,
    items: rowItemsOf(next.record),
    releaseGroup: rowReleaseGroupOf(next.record),
    created,
    changed,
  };
  return ok({ top: changed ? { ...doc.top, [doc.queueKey]: rows } : null, value });
};
