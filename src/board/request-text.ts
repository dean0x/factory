import type { CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import type { GuardValues } from '../guards/types.js';
import { isRecord } from '../migrate/inspect.js';
import { approvalLinkLabels, boardTextLimits, commandText, decisionKeys, requestFieldKeys, requestWords, type CommandText } from '../names.js';
import { checkFileTokens, textHasToken } from '../safety/secrets.js';
import type { DecisionAskInput, RequestField } from './contract.js';
import type { DecideRequest } from './decide.js';
import { freeWorkerOf, madeFreeHead } from './free-request.js';
import { answeredRequestOf, linkOfFields, type RequestLinkRules } from './requests.js';

type Field = readonly [label: string, text: string | null | undefined];
const fullHead = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export const checkRequestText = (guards: GuardValues, command: CommandText, ...fields: readonly Field[]): CliResult<void> => {
  for (const [label, text] of fields) {
    if (text == null) continue;
    const checked = checkFileTokens(text, guards, `Remove the token from the ${label}. Then run "${commandText(command)}" again.`, `the ${label} contains a token`);
    if (!checked.ok) return checked;
  }
  return ok(undefined);
};

type RequestText = Pick<DecisionAskInput, 'title' | typeof decisionKeys.question | 'options' | 'docs'> & { readonly fields?: readonly RequestField[] | null };
const shortFields = (input: RequestText, exempt: (field: RequestField) => boolean): Field[] => [
  ['title', input.title], [decisionKeys.question, input.question],
  ...input.options.slice(0, boardTextLimits.maxOptions).flatMap(({ key, text, why }): Field[] =>
    [['option key', key], ['option text', text], ['option reason', why]]),
  ...(input.fields ?? []).slice(0, boardTextLimits.maxRequestFields).flatMap((field): Field[] =>
    [['field label', field.label], ['field text', exempt(field) ? null : field.text]]),
  ...(input.docs ?? []).slice(0, boardTextLimits.maxRequestDocs).map((path): Field => ['document path', path]),
];

export const checkNewRequestText = (
  input: DecisionAskInput, rules: RequestLinkRules | undefined, guards: GuardValues, command: CommandText,
): CliResult<void> => {
  const head = madeFreeHead(input);
  const fields = shortFields(input, (field) => field.label === requestWords.freePushedHeadLabel && field.text === head && fullHead.test(field.text));
  if (input.link !== undefined) {
    const link = input.link;
    const parsed = rules?.parseHead(link.head);
    const headText = parsed?.ok && parsed.value === link.head ? null : link.head;
    fields.push(['link point', link.point], ['link item', link.item], ['link reference', link.ref], ['link head', headText]);
  }
  return checkRequestText(guards, command, ...fields);
};

const storedHeadCheck = (request: DecideRequest, rules: RequestLinkRules | undefined): ((field: RequestField) => boolean) => {
  const link = linkOfFields(request.fields, rules);
  const head = link.ok ? link.value?.head : undefined;
  const free = freeWorkerOf(request);
  return ({ label, text }) =>
    (label === approvalLinkLabels.head && text === head) ||
    (free.ok && free.value !== null && label === requestWords.freePushedHeadLabel && fullHead.test(text));
};

/** Use the exact proof text, or leave it out. An unchecked value cannot supply an exception. */
export const requestTextForPage = (request: DecideRequest, rules: RequestLinkRules | undefined): string | null => {
  const parsed = answeredRequestOf(request.canonical);
  if (!parsed.ok) return null;
  const exempt = storedHeadCheck(request, rules);
  const fields: unknown = parsed.value[decisionKeys.fields];
  const checkedFields = Array.isArray(fields) ? fields.map((field: unknown) => {
    if (!isRecord(field)) return field;
    const label = field[requestFieldKeys.label];
    const text = field[requestFieldKeys.text];
    return typeof label === 'string' && typeof text === 'string' && exempt({ label, text })
      ? { ...field, [requestFieldKeys.text]: null } : field;
  }) : fields;
  const checked = JSON.stringify({ ...parsed.value, [decisionKeys.fields]: checkedFields });
  return textHasToken(checked) ? null : request.canonical;
};

export const checkStoredRequestText = (
  request: DecideRequest, rules: RequestLinkRules | undefined, guards: GuardValues, command: CommandText,
): CliResult<void> => {
  const checked = checkRequestText(guards, command, ...shortFields(request, storedHeadCheck(request, rules)));
  if (!checked.ok) return checked;
  const exact = requestTextForPage(request, rules);
  return checkRequestText(guards, command, [`${requestWords.request} text`, exact === null ? request.canonical : null]);
};
