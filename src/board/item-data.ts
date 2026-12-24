import { z } from 'zod';
import { failure, usageError, type CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { boardKeys, boardLimits, commandLines, commandText, files, flags, flagText, issueLimits, itemWords, resultKeys, resultLimits } from '../names.js';
import type { BoardItem, ItemResult } from './contract.js';
import { storedTimeOf } from './stored-time.js';
import { visibleLineIssue } from './text.js';

const issueRef = z.string().refine((value) => {
  const matched = issueLimits.pattern.exec(value);
  return matched !== null && matched[0] === value && matched[1] !== '.' && matched[1] !== '..';
});
const issueKey = (ref: string): string => ref.toLowerCase();
const storedIssues = z.array(issueRef).refine((refs) => new Set(refs.map(issueKey)).size === refs.length);

export const resultKind = z.string().regex(boardLimits.tokenPattern).refine((kind) => visibleLineIssue(kind) === null);
const resultLine = (max: number) => z.string().min(1).max(max).refine((text) => text.trim() !== '' && visibleLineIssue(text) === null);
const storedResult = z.strictObject({
  [resultKeys.kind]: resultKind,
  [resultKeys.ref]: resultLine(resultLimits.maxRefChars).optional(),
  [resultKeys.version]: resultLine(resultLimits.maxVersionChars).optional(),
  [resultKeys.at]: z.string().refine((at) => storedTimeOf(at) !== null).optional(),
  [resultKeys.text]: resultLine(resultLimits.maxTextChars).optional(),
});

export const itemResultOf = (value: unknown): ItemResult | null => {
  const parsed = storedResult.safeParse(value);
  return parsed.success ? parsed.data : null;
};

/** Read old item data without a write, even when one or both values are unreadable. */
export const itemDataOf = ({ record }: BoardItem) => {
  const issues = Object.hasOwn(record, boardKeys.issues) ? storedIssues.safeParse(record[boardKeys.issues]) : undefined;
  const result = itemResultOf(record[boardKeys.result]);
  const unreadable: string[] = [];
  if (issues?.success === false) unreadable.push(boardKeys.issues);
  if (Object.hasOwn(record, boardKeys.result) && result === null) unreadable.push(boardKeys.result);
  return { issues: issues?.success === true ? issues.data : [], result, unreadable };
};

export const unreadableItemData = (id: string, key: string) =>
  failure(`${files.board}: the "${key}" of ${id} has the wrong form`, `Check the item in ${files.board}.`);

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
    const parsed = storedIssues.safeParse(item.record[boardKeys.issues]);
    if (!parsed.success) return unreadableItemData(item.id, boardKeys.issues);
    before = parsed.data;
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
