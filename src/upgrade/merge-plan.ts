import { holdsBlockMarker } from '../blocks/managed.js';
import { diffText, mergeText, type DiffLine, type MergeFault } from '../blocks/merge-text.js';
import { type CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { renamedFromOf } from '../blocks/status.js';
import { printable } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { shellWord } from '../core/shell-word.js';
import { blockMergeActions, blockNames, commands, commandText, flags, flagText, mergeBlockNames, mergeLimits, program, roles } from '../names.js';
import type { Layout } from '../state/layout.js';
import { packetBindingOf, packetStateOf, readBase, readPacket, type MergePacket, type StoredPacket } from './merge-store.js';
import { mergePacketOf } from './packet-data.js';
import { isChange, type BlockPlan } from './plan.js';

export type CheckMergedRole = (name: string, body: string) => string | null;

interface PacketInputs {
  readonly hash: string;
  readonly ownerPrefix: string;
}

type Cap = Extract<MergeFault, { kind: 'over-cap' }>['cap'];

const capText = {
  bytes: `${mergeLimits.maxBytes} bytes`,
  lines: `${mergeLimits.maxLines} lines`,
  'line-width': `the line-width limit of ${mergeLimits.maxLineBytes} bytes`,
} as const;

/** Plan one edited role block. The same check serves the preview and the read under the state lock. */
export const planMerge = async (
  deps: Deps, layout: Layout, plan: BlockPlan, checkRole: CheckMergedRole | null, inputs: PacketInputs | null = null, tree = false,
): Promise<BlockPlan> => {
  const { status, template } = plan;
  if (plan.action !== 'skip-edited' || status.kind !== 'edited' || template.target !== 'claudeFile' ||
      !mergeBlockNames.includes(template.name) || status.block.name === blockNames.safety) return plan;
  if (tree) {
    const name = renamedFromOf(status) ?? template.name;
    const local = `${commandText(commands.upgrade)} ${flagText(flags.home)} ${printable(shellWord(layout.home))}`;
    return { ...plan, action: blockMergeActions.skipMerge, reason: `block ${name} was edited, so ${program} keeps it. Run "${local}" to check for a merge.` };
  }
  if (checkRole === null) return { ...plan, reason: 'The merge could not check the role guards.' };
  const base = await readBase(deps, layout, status.block.sha);
  const overCap = (cap: Cap): BlockPlan => ({ ...plan, reason: `The merge text exceeds ${capText[cap]}.` });
  const conflict = (reason?: string, fullDiff?: readonly DiffLine[]): BlockPlan => {
    const diff = fullDiff === undefined ? diffText(status.block.body, template.body) : ok(fullDiff);
    let lines: readonly DiffLine[];
    if (diff.ok) lines = diff.value;
    else if (diff.error.kind === 'over-work') lines = diff.error.fullDiff;
    else return overCap(diff.error.cap);
    if (inputs === null) return { ...plan, reason: 'The merge packet could not check its inputs.' };
    if ([base, status.block.body, template.body].some((body) => body?.includes(inputs.ownerPrefix))) {
      return { ...plan, reason: `The merge packet cannot hold the ${roles.owner} prefix.` };
    }
    const binding = packetBindingOf(status.block, template, base, inputs.hash);
    const packet = mergePacketOf(binding, base, status.block.body, template.body, lines);
    return { ...plan, action: blockMergeActions.conflict, packet, ...(reason === undefined ? {} : { reason }) };
  };
  if (base === null) return conflict('There is no stored base for this block.');
  const merged = mergeText(base, status.block.body, template.body);
  if (!merged.ok) {
    if (merged.error.kind === 'over-cap') return overCap(merged.error.cap);
    return conflict(`The merge exceeds the edit limit of ${mergeLimits.maxEdits}.`, merged.error.fullDiff);
  }
  if (merged.value.kind !== 'clean') return conflict();
  if (holdsBlockMarker(merged.value.text)) return conflict('The merge contains a managed-block marker.');
  const guard = checkRole(template.name, merged.value.text);
  if (guard !== null) return conflict(`The merge conflicts with the text of the on guard ${guard}.`);
  return { ...plan, action: blockMergeActions.merge, merged: merged.value.text };
};

export const planMerges = async (
  deps: Deps, layout: Layout, plans: readonly BlockPlan[], checkRole: CheckMergedRole | null, inputs: PacketInputs | null, tree: boolean,
): Promise<readonly BlockPlan[]> => {
  const result: BlockPlan[] = [];
  for (const plan of plans) result.push(await planMerge(deps, layout, plan, checkRole, inputs, tree));
  return result;
};

export type PacketChange =
  | { readonly action: 'write'; readonly packet: MergePacket }
  | { readonly action: 'replace'; readonly old: StoredPacket; readonly packet: MergePacket }
  | { readonly action: 'open' | 'close'; readonly old: StoredPacket };

/** True when `upgrade` leaves no conflict in the block, so it closes the packet of the block. */
export const closesPacket = (plan: BlockPlan): boolean =>
  plan.action === 'current' || plan.action === blockMergeActions.ownerText || isChange(plan);

export const planPacketChanges = async (deps: Deps, layout: Layout, blocks: readonly BlockPlan[]): Promise<CliResult<readonly PacketChange[]>> => {
  const changes: PacketChange[] = [];
  for (const block of blocks) {
    const { template, packet } = block;
    if (template.target !== 'claudeFile' || !mergeBlockNames.includes(template.name)) continue;
    const closes = closesPacket(block);
    if (packet === undefined && !closes) continue;
    const read = await readPacket(deps, layout, template.name);
    if (!read.ok) return read;
    const old = read.value;
    if (packet === undefined) {
      if (old !== null) changes.push({ action: 'close', old });
    } else if (old === null) changes.push({ action: 'write', packet });
    else if (packetStateOf(old.packet, packet.binding) === 'open') changes.push({ action: 'open', old });
    else changes.push({ action: 'replace', old, packet });
  }
  return ok(changes);
};

export const packetSummaryOf = (change: PacketChange) => {
  const { binding, id } = change.action === 'write' || change.action === 'replace' ? change.packet : change.old.packet;
  return { target: 'claudeFile', block: binding.template, action: change.action, id,
    baseHash: binding.baseHash, ownerHash: binding.ownerHash, newHash: binding.newHash } as const;
};
