import { usageError, type CliResult } from '../cli/errors.js';
import type { BoardConfig, BoardField } from '../config/schema.js';
import { ok } from '../core/result.js';
import { boardIds, boardLimits, values } from '../names.js';
import type { FieldValue, FieldValues, RequestField } from './contract.js';
import { lineIssue, shown, visibleLineIssue } from './text.js';

/**
 * The owner fields of the setup (the `board` block of the config). The core has no default field and no default value: a field
 * that the setup does not name is refused, and so is a value outside the list. A field is display data and never proof.
 */

/** A field as a person types it: the name, and the value as text. */
export interface FieldInput {
  readonly name: string;
  readonly value: string;
}

type Target = BoardField['target'];

const [valuesKind, flagKind, tokenKind, itemKind, textKind] = values.boardKinds;

export const parentFieldOf = (board: BoardConfig | undefined) => board?.fields?.find((field) => field.kind === itemKind);

export const parentIdOf = (board: BoardConfig | undefined, fields: Readonly<Record<string, unknown>> | undefined): string | undefined => {
  const field = parentFieldOf(board);
  const value = field === undefined ? undefined : fields?.[field.name];
  return typeof value === 'string' ? value : undefined;
};

/** The target of the fields of an item and of a request. A field with the target `row` loads and has no use. */
export const [itemTarget, , requestTarget] = values.boardTargets;

const FLAG_ON = 'true';
const FLAG_OFF = 'false';

/** The fields that the setup declares for one target, in the order of the setup. No board block declares none. */
export const declaredFields = (board: BoardConfig | undefined, target: Target): readonly BoardField[] =>
  (board?.fields ?? []).filter((field) => field.target === target);

/** Only declared names become JSON keys. Stored data supplies values, not keys. */
export const storedFieldsOf = (
  holder: { readonly record: Readonly<Record<string, unknown>> },
  declared: readonly BoardField[],
): FieldValues =>
  Object.fromEntries(
    declared.flatMap((field): [string, FieldValue][] => {
      const value = holder.record[field.name];
      return typeof value === 'string' || typeof value === 'boolean' ? [[field.name, value]] : [];
    }),
  );

const valueOf = (field: BoardField, text: string): CliResult<FieldValue> => {
  switch (field.kind) {
    case valuesKind:
      return field.values.includes(text)
        ? ok(text)
        : usageError(`the field ${field.name} takes one of these values: ${field.values.join(', ')}`);
    case tokenKind:
      return boardLimits.tokenPattern.test(text)
        ? ok(text)
        : usageError(
            `the field ${field.name} takes a token: 1 to ${boardLimits.maxTokenChars} letters, digits, dots, underscores or hyphens`,
          );
    case itemKind:
      return boardIds.item.test(text) ? ok(text) : usageError(`the field ${field.name} takes an item id such as B-12`);
    case flagKind:
      return text === FLAG_ON || text === FLAG_OFF
        ? ok(text === FLAG_ON)
        : usageError(`the field ${field.name} takes ${FLAG_ON} or ${FLAG_OFF}`);
    case textKind: {
      // The check of the whole text comes before the trim, so a trim can not hide a line break.
      const issue = visibleLineIssue(text) ?? lineIssue(text, boardLimits.maxTextFieldChars);
      return issue === null ? ok(text.trim()) : usageError(`the text of the field ${field.name} ${issue}`);
    }
    default: {
      const unreachable: never = field;
      return unreachable;
    }
  }
};

/**
 * The values of the fields that a person gave for one target. A name that the setup does not declare for the target, a name
 * that is given twice and a value that the field does not take are usage errors (exit 2) that name the field. With
 * `complete`, each required field of the target must be there too: this is the case for a new item, not for a change. A name
 * is found in the declared list and never as a key of an object, so a name such as `constructor` reaches nothing.
 */
export const resolveFields = (
  board: BoardConfig | undefined,
  target: Target,
  inputs: readonly FieldInput[],
  options: { readonly complete: boolean },
): CliResult<FieldValues> => {
  const declared = declaredFields(board, target);
  const given: Record<string, FieldValue> = {};
  for (const input of inputs) {
    const field = declared.find((candidate) => candidate.name === input.name);
    if (field === undefined) {
      const known = declared.length === 0 ? 'the setup declares none' : `the setup declares: ${declared.map((entry) => entry.name).join(', ')}`;
      return usageError(`the field ${shown(input.name)} is not declared for the ${target}; ${known}`);
    }
    if (Object.hasOwn(given, field.name)) return usageError(`the field ${field.name} is given twice`);
    const value = valueOf(field, input.value);
    if (!value.ok) return value;
    given[field.name] = value.value;
  }
  if (options.complete) {
    const missing = declared.find((field) => field.required && !Object.hasOwn(given, field.name));
    if (missing !== undefined) return usageError(`the field ${missing.name} is required`);
  }
  return ok(given);
};

/** The names of the declared fields of the kind `text` for one target. Their text needs the checks of each new board text. */
export const textFieldNames = (board: BoardConfig | undefined, target: Target): readonly string[] =>
  declaredFields(board, target).flatMap((field) => (field.kind === textKind ? [field.name] : []));

/**
 * Check the field list of a request against the fields that the setup declares for a request. A label with the name of a declared field
 * must hold a text that the field takes, and each required field must be there. Another label is free text. The list keeps the typed
 * text, so this gives no value to store, and no field of a request can become a key of the entry.
 */
export const checkRequestFields = (board: BoardConfig | undefined, fields: readonly RequestField[]): CliResult<void> => {
  for (const field of declaredFields(board, requestTarget)) {
    const given = fields.find(({ label }) => label === field.name);
    if (given === undefined) {
      if (field.required) return usageError(`the field ${field.name} is required`);
      continue;
    }
    const value = valueOf(field, given.text);
    if (!value.ok) return value;
  }
  return ok(undefined);
};
