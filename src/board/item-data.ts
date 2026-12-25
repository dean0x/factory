import { z } from 'zod';
import { failure, usageError, type CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { boardKeys, boardLimits, commandLines, commandText, files, flags, flagText, guardIds, issueLimits, itemWords, resultKeys, resultLimits } from '../names.js';
import type { RecipeBoard } from '../recipes/entry.js';
import type { BoardItem, ItemResult, ItemResultPatch } from './contract.js';
import { stageFlowOf } from './stages.js';
import { storedTimeOf } from './stored-time.js';
import { storedLineIssue, visibleLineIssue } from './text.js';

const issueRef = z.string().refine((value) => {
  const matched = issueLimits.pattern.exec(value);
  return matched !== null && matched[0] === value && matched[1] !== '.' && matched[1] !== '..';
});
const issueKey = (ref: string): string => ref.toLowerCase();
/** Stop on the first fault. A board can hold a long legacy list, so do not collect a validation error for every entry. */
const storedIssues = (value: unknown): readonly string[] | null => {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const entry of value) {
    const parsed = issueRef.safeParse(entry);
    if (!parsed.success) return null;
    const key = issueKey(parsed.data);
    if (seen.has(key)) return null;
    seen.add(key);
    refs.push(parsed.data);
  }
  return refs;
};

const resultKind = z.string().regex(boardLimits.tokenPattern).refine((kind) => visibleLineIssue(kind) === null);
const resultLine = (max: number) => z.string().refine((text) => storedLineIssue(text, max) === null);
const storedResult = z.strictObject({
  [resultKeys.kind]: resultKind,
  [resultKeys.ref]: resultLine(resultLimits.maxRefChars).optional(),
  [resultKeys.version]: resultLine(resultLimits.maxVersionChars).optional(),
  [resultKeys.at]: z.string().refine((at) => storedTimeOf(at) !== null).optional(),
  [resultKeys.text]: resultLine(resultLimits.maxTextChars).optional(),
});

const itemResultOf = (value: unknown): ItemResult | null => {
  const parsed = storedResult.safeParse(value);
  return parsed.success ? parsed.data : null;
};

/** Read old item data without a write, even when one or both values are unreadable. */
export const itemDataOf = ({ record }: BoardItem) => {
  const issues = Object.hasOwn(record, boardKeys.issues) ? storedIssues(record[boardKeys.issues]) : [];
  const result = itemResultOf(record[boardKeys.result]);
  const unreadable: string[] = [];
  if (issues === null) unreadable.push(boardKeys.issues);
  if (Object.hasOwn(record, boardKeys.result) && result === null) unreadable.push(boardKeys.result);
  return { issues: issues ?? [], result, unreadable };
};

export const unreadableItemData = (id: string, key: string) =>
  failure(
    `${files.board}: the "${key}" of ${id} has the wrong form`,
    `Check the item in ${files.board}. Run "${commandText(commandLines.itemList)} ${flagText(flags.all)} ${flagText(flags.json)}" to see which fields are unreadable.`,
  );

export interface IssueChanges {
  readonly add: readonly string[];
  readonly remove: ReadonlySet<string>;
}

export const checkIssues = (add: readonly string[] = [], remove: readonly string[] = []): CliResult<IssueChanges> => {
  const additions = z.array(issueRef).safeParse(add);
  const removals = z.array(issueRef).safeParse(remove);
  if (!additions.success || !removals.success) return usageError(itemWords.issueForm);
  const removed = new Set(removals.data.map(issueKey));
  if (additions.data.some((ref) => removed.has(issueKey(ref)))) return usageError('the same issue can not be added and removed');
  return ok({ add: additions.data, remove: removed });
};

/** Undefined means no change. Null means delete the key. Only a new entry can hit the cap. */
export const issuesAfter = (item: BoardItem | undefined, { add, remove }: IssueChanges): CliResult<readonly string[] | null | undefined> => {
  if (add.length === 0 && remove.size === 0) return ok(undefined);
  let before: readonly string[] = [];
  if (item !== undefined && Object.hasOwn(item.record, boardKeys.issues)) {
    const parsed = storedIssues(item.record[boardKeys.issues]);
    if (parsed === null) return unreadableItemData(item.id, boardKeys.issues);
    before = parsed;
  }
  const kept = before.filter((ref) => !remove.has(issueKey(ref)));
  const seen = new Set(kept.map(issueKey));
  const added: string[] = [];
  for (const ref of add) {
    const key = issueKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(ref);
  }
  if (added.length > 0 && kept.length + added.length > issueLimits.maxIssues) {
    return usageError(`an item can hold at most ${issueLimits.maxIssues} issues`,
      `Remove an issue with "${commandText(commandLines.itemUpdate)} ID ${flagText(flags.removeIssue)} REF".`);
  }
  if (added.length === 0 && kept.length === before.length) return ok(undefined);
  return ok(added.length === 0 && kept.length === 0 ? null : [...kept, ...added]);
};

const resultTimeOf = (text: string): string | null => {
  const match = resultLimits.timePattern.exec(text);
  const whole = match?.[1];
  if (whole === undefined || match?.[0] !== text) return null;
  return storedTimeOf(`${whole}.${(match[2] ?? '').padEnd(3, '0')}Z`);
};

const resultTextParts = [
  [resultKeys.ref, 'reference', resultLimits.maxRefChars],
  [resultKeys.version, resultKeys.version, resultLimits.maxVersionChars],
  [resultKeys.text, resultKeys.text, resultLimits.maxTextChars],
] as const;

/** Check the supplied parts before the lock. An unlisted kind is not a stage and is allowed. */
export const checkResultPatch = (board: RecipeBoard, patch: ItemResultPatch, guards: GuardValues): CliResult<ItemResultPatch> => {
  if (patch.kind !== undefined && !resultKind.safeParse(patch.kind).success) return usageError('the result kind must be a token');
  for (const [key, name, max] of resultTextParts) {
    const text = patch[key];
    if (text === undefined) continue;
    const issue = storedLineIssue(text, max);
    if (issue !== null) return usageError(`the result ${name} ${issue}`);
  }
  const at = patch.at === undefined ? undefined : resultTimeOf(patch.at);
  if (at === null) return usageError('the result time must be a UTC time with Z');
  if (patch.kind !== undefined && isGuardOn(guards, guardIds.boardEdits)) {
    const flow = stageFlowOf(board, patch.kind);
    if (flow !== undefined) return usageError(`the result kind ${patch.kind} is set only by the ${flow}`);
  }
  return ok(at === undefined ? patch : { ...patch, at });
};

/** Edit the result from the record read under the lock. Undefined means no change. */
export const resultAfter = (
  item: BoardItem, patch: ItemResultPatch, now: string, board: RecipeBoard, guards: GuardValues,
): CliResult<ItemResult | undefined> => {
  const before = itemResultOf(item.record[boardKeys.result]);
  if (before === null && Object.hasOwn(item.record, boardKeys.result)) return unreadableItemData(item.id, boardKeys.result);
  if (isGuardOn(guards, guardIds.boardEdits)) {
    const recorded = Object.hasOwn(item.record, boardKeys.mergedPrHead);
    if (before === null && recorded) return usageError(`the item ${item.id} records a head but has no result`);
    if (before !== null && (recorded || stageFlowOf(board, before.kind) !== undefined) &&
        (patch.kind !== undefined || patch.ref !== undefined || patch.at !== undefined)) {
      return usageError(`the result of ${item.id} takes only ${flagText(flags.resultVersion)} and ${flagText(flags.text)}`);
    }
  }
  const kind = patch.kind ?? before?.kind;
  if (kind === undefined) return usageError(`the first result needs ${flagText(flags.result)} KIND`);
  const ref = patch.ref ?? before?.ref;
  const version = patch.version ?? before?.version;
  const at = patch.at ?? (before === null ? now : before.at);
  const text = patch.text ?? before?.text;
  if (before?.kind === kind && before.ref === ref && before.version === version && before.at === at && before.text === text) {
    return ok(undefined);
  }
  return ok({
    kind,
    ...(ref === undefined ? {} : { ref }),
    ...(version === undefined ? {} : { version }),
    ...(at === undefined ? {} : { at }),
    ...(text === undefined ? {} : { text }),
  });
};
