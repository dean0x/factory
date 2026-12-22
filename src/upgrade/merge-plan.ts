import { holdsBlockMarker } from '../blocks/managed.js';
import { mergeText } from '../blocks/merge-text.js';
import { renamedFromOf } from '../blocks/status.js';
import { printable } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { shellWord } from '../core/shell-word.js';
import { blockMergeActions, commands, commandText, flags, flagText, mergeBlockNames, mergeLimits, program } from '../names.js';
import type { Layout } from '../state/layout.js';
import { readBase } from './merge-store.js';
import type { BlockPlan } from './plan.js';

export type CheckMergedRole = (name: string, body: string) => string | null;

const capText = {
  bytes: `${mergeLimits.maxBytes} bytes`,
  lines: `${mergeLimits.maxLines} lines`,
  'line-width': `the line-width limit of ${mergeLimits.maxLineBytes} bytes`,
} as const;

/** Plan one edited role block. The same check serves the preview and the read under the state lock. */
export const planMerge = async (
  deps: Deps, layout: Layout, plan: BlockPlan, checkRole: CheckMergedRole | null, tree = false,
): Promise<BlockPlan> => {
  const { status, template } = plan;
  if (plan.action !== 'skip-edited' || status.kind !== 'edited' || !mergeBlockNames.includes(template.name)) return plan;
  if (tree) {
    const name = renamedFromOf(status) ?? template.name;
    const local = `${commandText(commands.upgrade)} ${flagText(flags.home)} ${printable(shellWord(layout.home))}`;
    return { ...plan, action: blockMergeActions.skipMerge, reason: `block ${name} was edited, so ${program} keeps it. Run "${local}" to check for a merge.` };
  }
  const base = await readBase(deps, layout, status.block.sha);
  if (base === null) return plan;
  const merged = mergeText(base, status.block.body, template.body);
  if (!merged.ok) {
    return { ...plan, reason: merged.error.kind === 'over-cap'
      ? `The merge text exceeds ${capText[merged.error.cap]}.`
      : `The merge exceeds the edit limit of ${mergeLimits.maxEdits}.` };
  }
  if (merged.value.kind !== 'clean') return plan;
  if (holdsBlockMarker(merged.value.text)) return { ...plan, reason: 'The merge contains a managed-block marker.' };
  if (checkRole === null) return { ...plan, reason: 'The merge could not check the role guards.' };
  const conflict = checkRole(template.name, merged.value.text);
  if (conflict !== null) {
    return { ...plan, reason: `The merge conflicts with the text of the on guard ${conflict}.` };
  }
  return { ...plan, action: blockMergeActions.merge, merged: merged.value.text };
};

export const planMerges = async (
  deps: Deps, layout: Layout, plans: readonly BlockPlan[], checkRole: CheckMergedRole | null, tree: boolean,
): Promise<readonly BlockPlan[]> => {
  const result: BlockPlan[] = [];
  for (const plan of plans) result.push(await planMerge(deps, layout, plan, checkRole, tree));
  return result;
};
