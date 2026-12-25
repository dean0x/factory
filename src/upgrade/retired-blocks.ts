import { relative } from 'node:path';
import { parseBlocks, removeBlock, verifyBlock, type ParsedBlock } from '../blocks/managed.js';
import { readBlocks } from '../blocks/status.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, commandText, dirs, files, retiredBlockNames } from '../names.js';
import type { Layout } from '../state/layout.js';
import type { MovePlan } from './plan.js';

/** A block that the package does not have now. It is in the coordinator file, or only the node state still records it (`null`). */
export interface RetiredBlock {
  readonly name: string;
  readonly block: ParsedBlock | null;
}

export const isEditedRetired = ({ block }: RetiredBlock): boolean => block !== null && verifyBlock(block) === 'edited';

/**
 * The retired blocks of a node: each one that the coordinator file holds, and each name that the node state still records. A file that
 * can not be read as blocks gives none, because the check of the other blocks stops the run.
 */
export const planRetiredBlocks = async (
  deps: Deps, layout: Layout, recorded: Readonly<Record<string, unknown>>, moves: readonly MovePlan[],
): Promise<CliResult<readonly RetiredBlock[]>> => {
  const source = moves.find((move) => move.toPath === layout.claudeMd)?.fromPath ?? layout.claudeMd;
  const file = await readBlocks(deps, source);
  const blocks = file.kind === 'parsed' ? file.blocks : [];
  const retired: RetiredBlock[] = [];
  for (const name of retiredBlockNames) {
    const [block, ...more] = blocks.filter((found) => found.name === name);
    if (more.length > 0) {
      return failure(`${relative(layout.home, layout.claudeMd)}: block ${name} appears twice`,
        `Remove one of them, then run "${commandText(commands.upgrade)}" again.`);
    }
    if (block !== undefined || Object.hasOwn(recorded, name)) retired.push({ name, block: block ?? null });
  }
  return ok(retired);
};

/** The text without the retired blocks, or null when a block is not the block of the plan. */
export const withoutRetiredBlocks = (text: string, retired: readonly RetiredBlock[]): string | null => {
  let next = text;
  for (const { name, block } of retired) {
    const parsed = parseBlocks(next);
    if (!parsed.ok) return null;
    const [current, ...more] = parsed.value.filter((other) => other.name === name);
    if (more.length > 0 || current?.version !== block?.version || current?.sha !== block?.sha || current?.body !== block?.body) return null;
    if (current !== undefined) next = removeBlock(next, parsed.value, current);
  }
  return next;
};

export const retiredBlockLines = (retired: readonly RetiredBlock[]): readonly OutLine[] => retired.map((plan) => ({
  level: 'text',
  text: plan.block === null
    ? `block ${plan.name}: remove its record from ${files.nodeState}`
    : `block ${plan.name}: remove it, because the package does not have it now.` +
      (isEditedRetired(plan) ? ` The edited text goes to a new file in ${dirs.state}/${dirs.backups}.` : ''),
}));
