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

const capText = {
  bytes: `${mergeLimits.maxBytes} bytes`,
  lines: `${mergeLimits.maxLines} lines`,
  'line-width': `the line-width limit of ${mergeLimits.maxLineBytes} bytes`,
} as const;

/**
 * Plan one edited role block. A block that has no clean merge stays as it is, and the plan says why. The same check serves the preview
 * and the read under the state lock.
 */
export const planMerge = async (deps: Deps, layout: Layout, plan: BlockPlan, tree = false): Promise<BlockPlan> => {
  const { status, template } = plan;
  if (plan.action !== 'skip-edited' || status.kind !== 'edited' || template.target !== 'claudeFile' ||
      !mergeBlockNames.includes(template.name)) return plan;
  if (tree) {
    const name = renamedFromOf(status) ?? template.name;
    const local = `${commandText(commands.upgrade)} ${flagText(flags.home)} ${printable(shellWord(layout.home))}`;
    return { ...plan, action: blockMergeActions.skipMerge, reason: `block ${name} was edited, so ${program} keeps it. Run "${local}" to check for a merge.` };
  }
  const base = await readBase(deps, layout, status.block.sha);
  const keep = (reason: string): BlockPlan => ({ ...plan, reason });
  if (base === null) return keep('There is no stored base for this block.');
  const merged = mergeText(base, status.block.body, template.body);
  if (!merged.ok) {
    return keep(merged.error.kind === 'over-cap' ? `The merge text exceeds ${capText[merged.error.cap]}.` : `The merge exceeds the edit limit of ${mergeLimits.maxEdits}.`);
  }
  if (merged.value.kind !== 'clean') return keep('The new text conflicts with the edit.');
  if (holdsBlockMarker(merged.value.text)) return keep('The merge contains a managed-block marker.');
  return { ...plan, action: blockMergeActions.merge, merged: merged.value.text };
};

export const planMerges = async (
  deps: Deps, layout: Layout, plans: readonly BlockPlan[], tree: boolean,
): Promise<readonly BlockPlan[]> => {
  const result: BlockPlan[] = [];
  for (const plan of plans) result.push(await planMerge(deps, layout, plan, tree));
  return result;
};
