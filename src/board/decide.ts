import { failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { visibleLine, wrapText } from '../cli/output.js';
import { canonicalRequestText } from '../core/request-text.js';
import { ok, type Err } from '../core/result.js';
import { isRecord } from '../migrate/inspect.js';
import {
  boardIds,
  boardLimits,
  boardTextLimits,
  commandLines,
  commands,
  commandText,
  decideWords,
  decisionKeys,
  decisionLogKeys,
  files,
  maxFileBytes,
  optionKeys,
  requestFieldKeys,
  requestGroups,
  requestKinds,
  requestStates,
  requestWords,
  waitingKeys,
} from '../names.js';
import type { DecisionAnswer, RequestField, RequestGroup, RequestKind, RequestLink } from './contract.js';
import { checkStoredDoc } from './edit.js';
import type { DecisionRecordOption, DecisionRecordRequest } from './decision-record.js';
import type { DecisionLogDoc, WaitingDoc } from './files.js';
import { answeredRequestOf, hasNoInformationOptions, requestEntryRemedy, storedLinkOf, type RequestLinkRules } from './requests.js';
import { storedTimeOf } from './stored-time.js';
import { shown, visibleLineIssue } from './text.js';

/**
 * The pure steps of `decide` (design 4.10). Each step reads texts that the caller
 * has read and gives a result: none reads a file or a clock.
 *
 * The strict read refuses a text that the display changes, and it never trims a text. A message names a file and a part of the
 * request and repeats no stored text, except through the echo rule (`shown`).
 */

type Stored = Readonly<Record<string, unknown>>;

/**
 * A request that passed the strict read, with its canonical text. Missing context stays absent: the
 * open time, change time, group, kind and fields are null, and docs is an empty list. The canonical text keeps the stored form.
 */
export interface DecideRequest extends DecisionRecordRequest {
  /** The time at which the request was added, as the row holds it, or null for a row with no such key. */
  readonly openedAt: string | null;
  /** The time of the last change, as the row holds it, or null for a request that never changed. */
  readonly changedAt: string | null;
  /** The group of the request, or null for a row with no such key. */
  readonly group: RequestGroup | null;
  /** The checked doc texts: factory paths, folder links and web links. */
  readonly docs: readonly string[];
  /** The canonical request text. The log row keeps it as it is. */
  readonly canonical: string;
}

/** Where a `D-n` stands in the waiting file and in the decision log. */
export type RequestState =
  | { readonly kind: typeof requestStates.open }
  | { readonly kind: typeof requestStates.closed; readonly date: string | null }
  | { readonly kind: typeof requestStates.unknown };

const REQUEST_KEYS: readonly string[] = [
  waitingKeys.id,
  decisionKeys.title,
  decisionKeys.question,
  decisionKeys.options,
  decisionKeys.openedAt,
  decisionKeys.changedAt,
  decisionKeys.group,
  decisionKeys.kind,
  decisionKeys.fields,
  decisionKeys.docs,
];
const OPTION_KEYS: readonly string[] = [optionKeys.key, optionKeys.text, optionKeys.rec, optionKeys.why];
const FIELD_KEYS: readonly string[] = [requestFieldKeys.label, requestFieldKeys.text];

/** The words as a phrase: "a, b or c". */
const listOf = (words: readonly string[]): string => `${words.slice(0, -1).join(', ')} or ${words.at(-1) ?? ''}`;

/** A fault of the entry of a request (exit 1). The phrase names a part of the entry and never repeats its text. */
const strictFault = (id: string, phrase: string): Err<CliError> => failure(`${files.waiting}: ${id} ${phrase}`, requestEntryRemedy(id));

/** Why a text can not be one line of at most `max` characters that the display shows as it is, as a phrase, or null. The text is not trimmed. */
const textIssue = (text: string, max: number): string | null => {
  if (text.trim() === '') return 'is empty';
  return visibleLineIssue(text) ?? (text.length > max ? `is longer than ${max} characters` : null);
};

const textFieldOf = (id: string, value: unknown, label: string, max: number): CliResult<string> => {
  if (typeof value !== 'string') return strictFault(id, `has ${label} that is not text`);
  const issue = textIssue(value, max);
  return issue === null ? ok(value) : strictFault(id, `has ${label} that ${issue}`);
};

const optionOf = (id: string, value: unknown, position: number): CliResult<DecisionRecordOption> => {
  const label = `option ${position}`;
  if (!isRecord(value)) return strictFault(id, `has ${label} that is not an object`);
  if (Object.keys(value).some((key) => !OPTION_KEYS.includes(key))) {
    return strictFault(id, `has ${label} with a key other than ${listOf(OPTION_KEYS)}`);
  }
  const key = value[optionKeys.key];
  if (typeof key !== 'string' || !boardLimits.tokenPattern.test(key)) return strictFault(id, `has ${label} with a key that is not a token`);
  const text = textFieldOf(id, value[optionKeys.text], `the text of ${label}`, boardTextLimits.maxOptionChars);
  if (!text.ok) return text;
  const rec = value[optionKeys.rec];
  if (rec !== undefined && typeof rec !== 'boolean') {
    return strictFault(id, `has ${label} with a "${optionKeys.rec}" mark that is not true or false`);
  }
  const why = Object.hasOwn(value, optionKeys.why)
    ? textFieldOf(id, value[optionKeys.why], `the "${optionKeys.why}" of ${label}`, boardTextLimits.maxWhyChars)
    : ok(undefined);
  if (!why.ok) return why;
  return ok({ key, text: text.value, ...(rec === true ? { rec: true } : {}), ...(why.value === undefined ? {} : { why: why.value }) });
};

const optionsOf = (id: string, value: unknown, kind: RequestKind | null = null): CliResult<readonly DecisionRecordOption[]> => {
  if (hasNoInformationOptions(kind, value)) return ok([]);
  if (!Array.isArray(value) || value.length < 1 || value.length > boardTextLimits.maxOptions) {
    return strictFault(id, `has no list of 1 to ${boardTextLimits.maxOptions} options`);
  }
  const list: readonly unknown[] = value;
  const options: DecisionRecordOption[] = [];
  for (const [index, item] of list.entries()) {
    const option = optionOf(id, item, index + 1);
    if (!option.ok) return option;
    if (options.some((seen) => seen.key === option.value.key)) return strictFault(id, 'has an option key twice');
    options.push(option.value);
  }
  if (options.filter((option) => option.rec === true).length > 1) return strictFault(id, 'has more than one recommended option');
  return ok(options);
};

/** One time of the row: null when the row has no such key, else an exact stored time. A key with any other value is a fault. */
const timeOf = (id: string, record: Stored, key: typeof decisionKeys.openedAt | typeof decisionKeys.changedAt): CliResult<string | null> => {
  if (!Object.hasOwn(record, key)) return ok(null);
  const time = storedTimeOf(record[key]);
  return time === null ? strictFault(id, `has the key "${key}" with a value that is not an exact ISO time in UTC`) : ok(time);
};

/** The group of the row: null when the row has no such key, else a value of `requestGroups`. A key with any other value is a fault. */
const groupOf = (id: string, record: Stored): CliResult<RequestGroup | null> => {
  if (!Object.hasOwn(record, decisionKeys.group)) return ok(null);
  const value = record[decisionKeys.group];
  const group = Object.values(requestGroups).find((known) => known === value);
  return group === undefined ? strictFault(id, `has a "${decisionKeys.group}" that is not ${listOf(Object.values(requestGroups))}`) : ok(group);
};

/** The kind as stored, or null for an entry with no kind. No default changes the text of an old request. */
const kindOf = (id: string, record: Stored): CliResult<RequestKind | null> => {
  if (!Object.hasOwn(record, decisionKeys.kind)) return ok(null);
  const kind = Object.values(requestKinds).find((known) => known === record[decisionKeys.kind]);
  return kind === undefined ? strictFault(id, `has a "${decisionKeys.kind}" that is not ${listOf(Object.values(requestKinds))}`) : ok(kind);
};

const fieldsOf = (id: string, record: Stored): CliResult<readonly RequestField[] | null> => {
  if (!Object.hasOwn(record, decisionKeys.fields)) return ok(null);
  const value = record[decisionKeys.fields];
  if (!Array.isArray(value) || value.length > boardTextLimits.maxRequestFields) {
    return strictFault(id, `has no list of at most ${boardTextLimits.maxRequestFields} "${decisionKeys.fields}"`);
  }
  const list: readonly unknown[] = value;
  const fields: RequestField[] = [];
  for (const [index, field] of list.entries()) {
    const part = `field ${index + 1} of "${decisionKeys.fields}"`;
    if (!isRecord(field)) return strictFault(id, `has ${part} that is not an object`);
    if (Object.keys(field).some((key) => !FIELD_KEYS.includes(key))) {
      return strictFault(id, `has ${part} with a key other than ${listOf(FIELD_KEYS)}`);
    }
    const label = textFieldOf(id, field[requestFieldKeys.label], `the label of ${part}`, boardTextLimits.maxFieldLabelChars);
    if (!label.ok) return label;
    const text = textFieldOf(id, field[requestFieldKeys.text], `the text of ${part}`, boardTextLimits.maxFieldTextChars);
    if (!text.ok) return text;
    if (fields.some((seen) => seen.label === label.value)) return strictFault(id, `has a label twice in "${decisionKeys.fields}"`);
    fields.push({ label: label.value, text: text.value });
  }
  return ok(fields);
};

const docsOf = (id: string, record: Stored): CliResult<readonly string[]> => {
  if (!Object.hasOwn(record, decisionKeys.docs)) return ok([]);
  const value = record[decisionKeys.docs];
  if (!Array.isArray(value) || value.length > boardTextLimits.maxRequestDocs) {
    return strictFault(id, `has no list of at most ${boardTextLimits.maxRequestDocs} "${decisionKeys.docs}"`);
  }
  const list: readonly unknown[] = value;
  const docs: string[] = [];
  for (const path of list) {
    if (typeof path !== 'string' || !checkStoredDoc(path, commandLines.requestDoc).ok) {
      return strictFault(id, `has a doc in "${decisionKeys.docs}" that fails the doc rule`);
    }
    if (docs.includes(path)) return strictFault(id, `has a doc twice in "${decisionKeys.docs}"`);
    docs.push(path);
  }
  return ok(docs);
};

/**
 * The request of the waiting file, read strictly: exact request, option and field keys; a canonical id; one-line text within
 * the write caps, with no hidden character; distinct option keys, field labels and doc paths; and an exact stored time and known
 * group and kind when present. Only an information request can have no options. The byte cap applies only to request edits.
 * Each fault is exit 1 with the restore, close and add remedy. No text is trimmed. The canonical text covers
 * the whole entry. Doc text is not part of the entry.
 */
export const strictRequestOf = (waiting: WaitingDoc, id: string): CliResult<DecideRequest> => {
  const found = waiting.items.find((item) => item.id === id);
  if (found === undefined) return failure(`${files.waiting} has no ${requestWords.request} ${shown(id)}`);
  const record: Stored = found.record;
  if (!boardIds.canonicalRequest.test(id)) return strictFault(id, 'has an id that is not of the form D-n with no leading zero');
  if (Object.keys(record).some((key) => !REQUEST_KEYS.includes(key))) {
    return strictFault(id, `has a key other than ${listOf(REQUEST_KEYS)}`);
  }
  const title = textFieldOf(id, record[decisionKeys.title], 'a title', boardTextLimits.maxTitleChars);
  if (!title.ok) return title;
  const question = textFieldOf(id, record[decisionKeys.question], 'a question', boardTextLimits.maxQuestionChars);
  if (!question.ok) return question;
  const kind = kindOf(id, record);
  if (!kind.ok) return kind;
  const options = optionsOf(id, record[decisionKeys.options], kind.value);
  if (!options.ok) return options;
  const openedAt = timeOf(id, record, decisionKeys.openedAt);
  if (!openedAt.ok) return openedAt;
  const changedAt = timeOf(id, record, decisionKeys.changedAt);
  if (!changedAt.ok) return changedAt;
  const group = groupOf(id, record);
  if (!group.ok) return group;
  const fields = fieldsOf(id, record);
  if (!fields.ok) return fields;
  const docs = docsOf(id, record);
  if (!docs.ok) return docs;
  const canonical = canonicalRequestText(record);
  if (!canonical.ok) return strictFault(id, `holds a value that JSON can not hold: ${canonical.error}`);
  return ok({
    id,
    title: title.value,
    question: question.value,
    options: options.value,
    openedAt: openedAt.value,
    changedAt: changedAt.value,
    group: group.value,
    kind: kind.value,
    fields: fields.value,
    docs: docs.value,
    canonical: canonical.value,
  });
};

/** The date of a row is the first 10 characters of its time: `2030-01-02`. */
const DATE_CHARS = 10;

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Where the `D-n` stands. A number in both files is exit 1 that names both files. Any row of the log closes its request. */
export const requestStateOf = (waiting: WaitingDoc, log: DecisionLogDoc, id: string): CliResult<RequestState> => {
  const waits = waiting.items.some((item) => item.id === id);
  const row = log.rows.find((entry) => entry.id === id);
  if (row === undefined) return ok({ kind: waits ? requestStates.open : requestStates.unknown });
  if (waits) {
    return failure(`${requestWords.request} ${id} is in ${files.waiting} and in ${files.decisionLog}; restore the files from the last commit`);
  }
  return ok({ kind: requestStates.closed, date: textOrNull(row.record[decisionLogKeys.date]) });
};

const unknownRequest = (id: string): Err<CliError> =>
  usageError(
    `${files.waiting} has no ${requestWords.request} ${shown(id)}`,
    `Run "${commandText(commandLines.requestList)}" to see the open ${requestWords.requests}.`,
  );

/** The state that lets an answer go on. An id that is not open is a usage error (exit 2) that names the state. */
export const requireOpen = (state: RequestState, id: string): CliResult<void> => {
  switch (state.kind) {
    case requestStates.open:
      return ok(undefined);
    case requestStates.unknown:
      return unknownRequest(id);
    case requestStates.closed:
      return usageError(
        `${requestWords.request} ${shown(id)} is closed${state.date === null ? '' : ` (${shown(state.date)})`}`,
        `Read the answer with "${commandText(`${commands.decide} ${decideWords.read}`)} ${id}". For a new answer, add a new ${requestWords.request} with "${commandText(commandLines.requestAdd)}".`,
      );
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

/** One request as a reader sees it. A part that the board files do not hold is null, and never a guess. */
export interface DecisionView {
  readonly id: string;
  readonly state: typeof requestStates.open | typeof requestStates.closed;
  readonly title: string | null;
  readonly question: string | null;
  readonly kind: RequestKind | null;
  readonly options: readonly DecisionRecordOption[];
  /** The stored decision: the key of an option, or free text. Null for an open request. */
  readonly decision: string | null;
  /** The option that the decision names, or null. */
  readonly option: DecisionRecordOption | null;
  /** The name as the row holds it, or null when the row states none. */
  readonly givenBy: string | null;
  readonly date: string | null;
  readonly at: string | null;
  readonly note: string | null;
  readonly link: RequestLink | null;
}

const openViewOf = (request: DecideRequest, link: RequestLink | null): DecisionView => ({
  id: request.id, state: requestStates.open, title: request.title, question: request.question, kind: request.kind, options: request.options,
  decision: null, option: null, givenBy: null, date: null, at: null, note: null, link,
});

/** The row of a closed request. A part of the request text that can not be read stays out, so an old row always shows. */
const closedViewOf = (id: string, row: Stored, link: RequestLink | null): DecisionView => {
  const text = textOrNull(row[decisionLogKeys.request]);
  const read = text === null ? null : answeredRequestOf(text);
  const request = read?.ok === true ? read.value : {};
  const kind = kindOf(id, request);
  const options = optionsOf(id, request[decisionKeys.options], kind.ok ? kind.value : null);
  const decision = textOrNull(row[decisionLogKeys.decision]);
  const given = [decisionLogKeys.givenBy, decisionLogKeys.by, decisionLogKeys.decider].map((key) => textOrNull(row[key]));
  return {
    id,
    state: requestStates.closed,
    title: textOrNull(request[decisionKeys.title]) ?? textOrNull(row[decisionLogKeys.item])?.slice(id.length).replace(/^:?\s*/u, '') ?? null,
    question: textOrNull(request[decisionKeys.question]),
    kind: kind.ok ? kind.value : null,
    options: options.ok ? options.value : [],
    decision,
    option: (options.ok ? options.value.find(({ key }) => key === decision) : undefined) ?? null,
    givenBy: given.find((name) => name !== null) ?? null,
    date: textOrNull(row[decisionLogKeys.date]),
    at: textOrNull(row[decisionLogKeys.at]),
    note: textOrNull(row[decisionLogKeys.note]),
    link,
  };
};

/** The view of one request. An id that no file holds is a usage error, and an open entry must pass the strict read. */
export const decisionViewOf = (waiting: WaitingDoc, log: DecisionLogDoc, id: string, rules: RequestLinkRules | undefined): CliResult<DecisionView> => {
  const state = requestStateOf(waiting, log, id);
  if (!state.ok) return state;
  const row = log.rows.find((entry) => entry.id === id);
  if (row !== undefined) {
    const link = storedLinkOf('log', row, rules);
    return ok(closedViewOf(id, row.record, link.ok ? link.value : null));
  }
  const entry = waiting.items.find((item) => item.id === id);
  if (entry === undefined) return unknownRequest(id);
  const request = strictRequestOf(waiting, id);
  if (!request.ok) return request;
  const link = storedLinkOf('waiting', entry, rules);
  return ok(openViewOf(request.value, link.ok ? link.value : null));
};

/** The option of an answer. An option that the request does not have is exit 2. */
export const chosenOptionOf = (request: DecideRequest, key: string): CliResult<DecisionRecordOption> => {
  const found = request.options.find((option) => option.key === key);
  return found === undefined
    ? usageError(`${shown(key)} is not an option of ${request.id}; the options are: ${request.options.map((option) => option.key).join(', ')}`)
    : ok(found);
};

/**
 * The check under the lock: the request is still open, and its text is the text that the caller read. A request that changed stays
 * open and gets no answer.
 */
export const recheckRequest = (waiting: WaitingDoc, log: DecisionLogDoc, { id, canonical }: DecideRequest): CliResult<DecideRequest> => {
  const state = requestStateOf(waiting, log, id);
  if (!state.ok) return state;
  const open = requireOpen(state.value, id);
  if (!open.ok) return open;
  const request = strictRequestOf(waiting, id);
  if (!request.ok || request.value.canonical === canonical) return request;
  return failure(
    `${requestWords.request} ${id} changed while this command ran`,
    `Run "${commandText(`${commands.decide} ${decideWords.read}`)} ${id}" to see the ${requestWords.request} as it is now.`,
  );
};

const LOG_ROOM_REMEDY = `Do not remove rows from ${files.decisionLog}: the log gives the next D-n and the state of each ${requestWords.request}. "${commandText(commands.doctor)}" shows how full the board files are.`;

/** The new text of the decision log must fit in the cap of a file. The count is in bytes. */
export const requireLogRoom = (logText: string): CliResult<void> =>
  Buffer.byteLength(logText, 'utf8') > maxFileBytes
    ? failure(`${files.decisionLog} would be larger than the cap of ${maxFileBytes} bytes`, LOG_ROOM_REMEDY)
    : ok(undefined);

/** The note of an answer: one line of 1 to 500 characters that the display shows as it is. A bad note is exit 2. The note is not trimmed. */
export const checkNote = (text: string): CliResult<string> => {
  const issue = textIssue(text, boardTextLimits.maxNoteChars);
  return issue === null ? ok(text) : usageError(`the note ${issue}`);
};

/**
 * The row of the decision log for an answer: `item`, `decision` (the option key), `date`, `at`, `given_by` when the user stated a
 * name, `request` (the canonical text as it is) and `note` when there is one. The option must be one of the request.
 */
export const decideLogRow = (request: DecideRequest, { option, givenBy, note, at }: DecisionAnswer): CliResult<Stored> => {
  if (!request.options.some((entry) => entry.key === option)) {
    return failure(`${files.decisionLog}: the option of the row is not an option of ${request.id}`);
  }
  if (storedTimeOf(at) === null) return failure(`${files.decisionLog}: the time of the row is not an exact ISO time in UTC`);
  return ok({
    [decisionLogKeys.item]: `${request.id}: ${request.title.trim()}`,
    [decisionLogKeys.decision]: option,
    [decisionLogKeys.date]: at.slice(0, DATE_CHARS),
    [decisionLogKeys.at]: at,
    ...(givenBy === null ? {} : { [decisionLogKeys.givenBy]: givenBy }),
    [decisionLogKeys.request]: request.canonical,
    ...(note === null ? {} : { [decisionLogKeys.note]: note }),
  });
};

/** The mark at the start of each line of a stored decision text, so that no line of the text can look like a label of the output. */
const BLOCK_MARK = '> ';

const terminalColumns = (character: string): number => character.charCodeAt(0) <= 0x7f ? 1 : 2;

/** Show each line of decision text in full. Old control characters show as escapes, not as layout. */
export const decisionBlockLines = (label: string, text: string, columns: number): readonly string[] => {
  const width = Math.max(2, columns - BLOCK_MARK.length);
  const prefix = `${label}: `;
  const fitsLabel = width - prefix.length >= 2;
  const indent = fitsLabel ? ' '.repeat(prefix.length) : '';
  const labelRows = fitsLabel ? [] : wrapText(prefix, width);
  const body = text.split('\n').flatMap((line) => wrapText(visibleLine(line), width - indent.length, terminalColumns));
  return [...labelRows, ...body.map((line, index) => `${fitsLabel && index === 0 ? prefix : indent}${line}`)]
    .map((line) => `${BLOCK_MARK}${line}`);
};
