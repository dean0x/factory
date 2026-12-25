import { failure, type CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { isRecord } from '../migrate/inspect.js';
import {
  approvalLinkLabels,
  boardIds,
  boardLimits,
  boardTextLimits,
  commandLines,
  commands,
  commandText,
  decisionKeys,
  decisionLogKeys,
  files,
  keys,
  optionKeys,
  requestFieldKeys,
  requestGroups,
  requestHash,
  requestKinds,
  requestWords,
  waitingKeys,
} from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { BoardRequest, RequestGroup, RequestKind, RequestLink } from './contract.js';
import { docTextCap } from './doc-entry.js';
import type { DecisionRow, WaitingDoc, WaitingItem } from './files.js';
import { storedTimeOf } from './stored-time.js';

/**
 * The requests of the waiting file as the commands show them. The reader of the file checks the id of an entry and nothing else, so
 * a key that a hand edit left out, or a key with a value of another type, reads as null and never stops a list.
 */

/** The title of a waiting entry, or null when the entry has none. */
export const requestTitleOf = (item: WaitingItem): string | null => {
  const title = item.record[decisionKeys.title];
  return typeof title === 'string' && title.trim() !== '' ? title : null;
};

/** The keys of the options of a waiting entry, in order. An option with no text key is left out. */
export const optionKeysOf = (item: WaitingItem): readonly string[] => {
  const options = item.record[decisionKeys.options];
  if (!Array.isArray(options)) return [];
  return options.flatMap((option): string[] => {
    if (!isRecord(option)) return [];
    const key = option[optionKeys.key];
    return typeof key === 'string' ? [key] : [];
  });
};

/** The group of a waiting entry: a word of `requestGroups`. A group that is missing, or is any other value, reads as `now`. */
const groupOf = (item: WaitingItem): RequestGroup => {
  const group = item.record[decisionKeys.group];
  return Object.values(requestGroups).find((known) => known === group) ?? requestGroups.now;
};

/** A missing or unknown kind reads as decision for the list. The strict read checks the stored kind. */
const kindOf = (item: WaitingItem): RequestKind => {
  const kind = item.record[decisionKeys.kind];
  return Object.values(requestKinds).find((known) => known === kind) ?? requestKinds.decision;
};

const questionOf = (item: WaitingItem): string | null => {
  const question = item.record[decisionKeys.question];
  return typeof question === 'string' ? question : null;
};

const longerThan = (value: unknown, limit: number): boolean => typeof value === 'string' && value.length > limit;

/** Check caps without changing which stored shapes a close or doc edit accepts. */
export const requestPartLimitIssue = (row: Readonly<Record<string, unknown>>): string | null => {
  const limits = boardTextLimits;
  if (longerThan(row[decisionKeys.title], limits.maxTitleChars)) return `the title is longer than ${limits.maxTitleChars} characters`;
  if (longerThan(row[decisionKeys.question], limits.maxQuestionChars)) return `the question is longer than ${limits.maxQuestionChars} characters`;
  const options = row[decisionKeys.options];
  if (Array.isArray(options)) {
    if (options.length > limits.maxOptions) return `a ${requestWords.request} holds at most ${limits.maxOptions} options`;
    for (const option of options as readonly unknown[]) {
      if (!isRecord(option)) continue;
      if (longerThan(option[optionKeys.key], boardLimits.maxTokenChars)) return `an option key is longer than ${boardLimits.maxTokenChars} characters`;
      if (longerThan(option[optionKeys.text], limits.maxOptionChars)) return `the option text is longer than ${limits.maxOptionChars} characters`;
      if (longerThan(option[optionKeys.why], limits.maxWhyChars)) return `the option reason is longer than ${limits.maxWhyChars} characters`;
    }
  }
  const fields = row[decisionKeys.fields];
  if (Array.isArray(fields)) {
    if (fields.length > limits.maxRequestFields) return `a ${requestWords.request} holds at most ${limits.maxRequestFields} fields`;
    for (const field of fields as readonly unknown[]) {
      if (!isRecord(field)) continue;
      if (longerThan(field[requestFieldKeys.label], limits.maxFieldLabelChars)) return `the field label is longer than ${limits.maxFieldLabelChars} characters`;
      if (longerThan(field[requestFieldKeys.text], limits.maxFieldTextChars)) return `the field text is longer than ${limits.maxFieldTextChars} characters`;
    }
  }
  const docs = row[decisionKeys.docs];
  if (Array.isArray(docs)) {
    if (docs.length > limits.maxRequestDocs) return `a ${requestWords.request} holds at most ${limits.maxRequestDocs} docs`;
    for (const doc of docs as readonly unknown[]) {
      if (typeof doc === 'string' && doc.length > docTextCap(doc)) return `a doc is longer than ${docTextCap(doc)} characters`;
    }
  }
  return null;
};

/** The remedy of a fault of a stored entry: restore it, or, when it was never changed, close it and add it again. */
export const requestEntryRemedy = (id: string): string =>
  `Restore the entry in ${files.waiting} from the last commit. If the ${requestWords.request} is not changed, close it with "${commandText(commandLines.requestClose)} ${id}" and add a new ${requestWords.request} with "${commandText(commandLines.requestAdd)}".`;

/**
 * The time that names the version of a stored request: the change time, or the open time of a request that never changed, or null
 * for an old entry with no time. A stored time with a wrong form is a failure. A wrong change time never falls back to the open time.
 */
export const requestVersionOf = (id: string, record: Readonly<Record<string, unknown>>): CliResult<string | null> => {
  const timeKeys = [decisionKeys.changedAt, decisionKeys.openedAt].filter((key) => Object.hasOwn(record, key));
  const wrong = timeKeys.find((key) => storedTimeOf(record[key]) === null);
  if (wrong !== undefined) return failure(`${files.waiting}: the "${wrong}" of ${id} is not an exact ISO time in UTC`, requestEntryRemedy(id));
  const [current] = timeKeys;
  return ok(current === undefined ? null : storedTimeOf(record[current]));
};

/** Only a stored information request with an empty list has nothing to decide. */
export const hasNoInformationOptions = (kind: unknown, options: unknown): boolean =>
  kind === requestKinds.information && Array.isArray(options) && options.length === 0;

export const requestsOf = (waiting: WaitingDoc): readonly BoardRequest[] =>
  waiting.items.map((item) => ({
    id: item.id,
    title: requestTitleOf(item),
    options: optionKeysOf(item),
    openedAt: storedTimeOf(item.record[decisionKeys.openedAt]),
    group: groupOf(item),
    kind: kindOf(item),
    question: questionOf(item),
    changedAt: storedTimeOf(item.record[decisionKeys.changedAt]),
  }));

/** The recipe supplies its approval point ids and its reference and head parsers. */
export interface RequestLinkRules {
  readonly points: readonly string[];
  readonly parseRef: (text: string) => CliResult<string>;
  readonly parseHead: (text: string) => CliResult<string>;
}

const LINK_LABELS: ReadonlySet<string> = new Set(Object.values(approvalLinkLabels));
const LOG_LINK_KEYS = [decisionLogKeys.point, decisionLogKeys.boardItem, decisionLogKeys.ref, decisionLogKeys.head];

type LinkParts = Readonly<Record<keyof RequestLink, unknown>>;
const linkFault = (reason: string) => failure(`the ${requestWords.request} link ${reason}`);

export const approvalLinkRemedy = `Run "${commandText(commands.doctor)}" to check the board files. Check the ${keys.root.recipe} link rules. If necessary, restore a valid state from trusted history. A new ${requestWords.request} does not clear the invalid row.`;

/** Stored faults are failures, never usage errors. No stored value supplies the error text. */
const linkOfParts = (parts: LinkParts, rules: RequestLinkRules | undefined): CliResult<RequestLink> => {
  if (rules === undefined) return linkFault('has no approval link rules');
  if (typeof parts.point !== 'string' || !rules.points.includes(parts.point)) return linkFault('has an invalid approval point');
  if (typeof parts.item !== 'string' || !boardIds.item.test(parts.item)) return linkFault('has an invalid board item');
  if (typeof parts.ref !== 'string') return linkFault('has no reference text');
  const ref = rules.parseRef(parts.ref);
  if (!ref.ok) return linkFault('has an invalid reference');
  if (typeof parts.head !== 'string') return linkFault('has no head text');
  const head = rules.parseHead(parts.head);
  if (!head.ok) return linkFault('has an invalid head');
  return ok({ point: parts.point, item: parts.item, ref: ref.value, head: head.value });
};

/** No board item label means no link. Once present, every link label must occur once with a valid value. */
export const linkOfFields = (fields: unknown, rules: RequestLinkRules | undefined): CliResult<RequestLink | null> => {
  if (fields === undefined || fields === null) return ok(null);
  if (!Array.isArray(fields)) return linkFault('needs a list of fields');
  const list: readonly unknown[] = fields;
  if (!list.some((field) => isRecord(field) && field[requestFieldKeys.label] === approvalLinkLabels.item)) return ok(null);
  const values = new Map<string, unknown>();
  for (const field of list) {
    if (!isRecord(field)) continue;
    const label = field[requestFieldKeys.label];
    if (typeof label !== 'string' || !LINK_LABELS.has(label)) continue;
    if (values.has(label)) return linkFault('has a duplicate label');
    values.set(label, field[requestFieldKeys.text]);
  }
  return linkOfParts({
    point: values.get(approvalLinkLabels.point), item: values.get(approvalLinkLabels.item),
    ref: values.get(approvalLinkLabels.ref), head: values.get(approvalLinkLabels.head),
  }, rules);
};

/** Old rows have no link keys. Any partial link is a fault, not an old row. The row remains a display copy. */
export const linkOfRow = (row: Readonly<Record<string, unknown>>, rules: RequestLinkRules | undefined): CliResult<RequestLink | null> => {
  if (!LOG_LINK_KEYS.some((key) => Object.hasOwn(row, key))) return ok(null);
  if (!LOG_LINK_KEYS.every((key) => Object.hasOwn(row, key))) return linkFault('lacks one or more keys in the decision log');
  return linkOfParts({
    point: row[decisionLogKeys.point],
    item: row[decisionLogKeys.boardItem],
    ref: row[decisionLogKeys.ref],
    head: row[decisionLogKeys.head],
  }, rules);
};

/** Read only the request inside the hash wrapper. */
export const answeredRequestOf = (requestText: string): CliResult<Readonly<Record<string, unknown>>> => {
  const parsed = parseJsonText(requestText);
  if (!parsed.ok) return failure(parsed.error);
  const wrapper = parsed.value;
  if (
    !isRecord(wrapper) || Object.keys(wrapper).length !== Object.keys(requestHash.keys).length ||
    wrapper[requestHash.keys.tag] !== requestHash.tag || wrapper[requestHash.keys.version] !== requestHash.version
  ) {
    return failure(`the answered ${requestWords.request} text has an invalid hash wrapper`);
  }
  const request = wrapper[requestHash.keys.request];
  if (!isRecord(request)) return failure(`the hash wrapper has no ${requestWords.request} object`);
  return ok(request);
};

export const approvalLinkFault = (id: string | null) => failure(
  id === null ? `a linked approval row has no ${requestWords.request} id` : `the link of ${requestWords.request} ${JSON.stringify(id)} is invalid`,
  approvalLinkRemedy,
);

interface StoredLink {
  readonly link: RequestLink | null;
  readonly itemMention?: string;
  readonly request?: Readonly<Record<string, unknown>>;
}

const unlinked = ok({ link: null });

const namesItem = (fields: unknown, item: string): boolean =>
  Array.isArray(fields) && fields.some((field: unknown) =>
    isRecord(field) && field[requestFieldKeys.label] === approvalLinkLabels.item && field[requestFieldKeys.text] === item,
  );

const reservedField = (field: unknown): field is Readonly<Record<string, unknown>> => {
  if (!isRecord(field)) return false;
  const label = field[requestFieldKeys.label];
  return typeof label === 'string' && LINK_LABELS.has(label);
};

const storedFieldsLink = (
  fields: unknown, id: string | null, rules: RequestLinkRules | undefined, allowMention: boolean,
): CliResult<StoredLink> => {
  const link = linkOfFields(fields, rules);
  if (link.ok && link.value !== null && id !== null) return ok({ link: link.value });
  if (link.ok && link.value === null && (!Array.isArray(fields) || !fields.some(reservedField))) return unlinked;
  if (allowMention && Array.isArray(fields)) {
    const [first, ...rest] = fields.filter(reservedField);
    const item = first?.[requestFieldKeys.text];
    if (rest.length === 0 && first?.[requestFieldKeys.label] === approvalLinkLabels.item && typeof item === 'string' && boardIds.item.test(item)) {
      return ok({ link: null, itemMention: item });
    }
  }
  return approvalLinkFault(id);
};

/** Read one stored row. With an item scope, ignore rows that do not name that item. */
export const storedLinkOf = (
  source: 'waiting' | 'log', { id, record }: DecisionRow, rules: RequestLinkRules | undefined, item?: string,
): CliResult<StoredLink> => {
  if (source === 'waiting') {
    const fields = record[decisionKeys.fields];
    return item !== undefined && !namesItem(fields, item) ? unlinked : storedFieldsLink(fields, id, rules, true);
  }

  const inScope = item === undefined || record[decisionLogKeys.boardItem] === item;
  if (!Object.hasOwn(record, decisionLogKeys.by)) {
    if (!inScope) return unlinked;
    const link = linkOfRow(record, rules);
    return !link.ok || (link.value !== null && id === null) ? approvalLinkFault(id) : ok({ link: link.value });
  }

  // The display keys only identify the scope of an answer whose request cannot be read.
  const text = record[decisionLogKeys.request];
  if (typeof text !== 'string') return inScope ? approvalLinkFault(id) : unlinked;
  const request = answeredRequestOf(text);
  if (!request.ok) return inScope ? approvalLinkFault(id) : unlinked;
  const fields = request.value[decisionKeys.fields];
  if (item !== undefined && !namesItem(fields, item)) return unlinked;
  if (id === null || request.value[waitingKeys.id] !== id) return approvalLinkFault(id);
  const link = storedFieldsLink(fields, id, rules, false);
  return link.ok ? ok({ link: link.value.link, request: request.value }) : link;
};
