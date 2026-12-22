import { relative } from 'node:path';
import type { CliError } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { commands, commandText, mergeBlockNames, mergeLimits, overwriteCommand, packetApplyOf, places } from '../names.js';
import type { Layout } from '../state/layout.js';
import { closesPacket } from './merge-plan.js';
import { checkBaseFolders, checkPacketFolders, packetBindingOf, packetStateOf, readBase, readPacket, type PacketState, type StoredPacket } from './merge-store.js';
import type { BlockPlan } from './plan.js';

/** The blocks on disk, planned as `upgrade` plans them, and the hash of the current inputs. */
export interface CurrentInputs {
  readonly blocks: readonly BlockPlan[];
  readonly hash: string;
}

/** The facts of one stored packet for an output. The id is null when the packet file cannot be used. */
export interface PacketReport {
  readonly block: string;
  readonly id: string | null;
  readonly state: PacketState;
}

export interface PacketStatus {
  readonly packets: readonly PacketReport[];
  /** One line for each fault and for each packet. No line holds a body text, a hash or the name of a draft. */
  readonly lines: readonly string[];
}

/** The remedy of an edited block with an open packet. */
export const openPacketRemedy = (block: string): string =>
  `Write the draft that the packet names, then run "${commandText(packetApplyOf(block))}" in a terminal window outside a ${places.session}.`;

const faultLine = ({ message, hint }: CliError): string => [`${message}.`, hint].filter(Boolean).join(' ');

const closingLine = async (deps: Deps, layout: Layout): Promise<string | null> => {
  const folder = `${relative(layout.home, layout.mergeClosingDir)}/`;
  const limit = mergeLimits.maxPruneEntries;
  const entries = await deps.fs.listLimited(layout.mergeClosingDir, limit);
  if (!entries.ok) return `Cannot list ${folder}. Check access to the folder.`;
  const count = entries.value.length;
  if (count === 0) return null;
  const label = count >= limit ? `at least ${limit} entries` : `${count} ${count === 1 ? 'entry' : 'entries'}`;
  return `${folder} has ${label}. Read the files, then move them away.`;
};

/**
 * Compare the packet with the block on disk, as `upgrade` does. A block that stops `upgrade` proves nothing. With no edited block
 * behind the packet, no conflict is left.
 */
const stateOf = async (
  deps: Deps, layout: Layout, { packet }: StoredPacket, plan: BlockPlan | undefined, inputs: CurrentInputs | null,
): Promise<PacketState> => {
  if (inputs === null || plan?.action === 'refuse-other') return packetStateOf(packet, null);
  if (plan?.status.kind !== 'edited') return 'stale';
  const { block } = plan.status;
  return packetStateOf(packet, packetBindingOf(block, plan.template, await readBase(deps, layout, block.sha), inputs.hash));
};

const packetLine = (block: string, file: string, state: PacketState, plan: BlockPlan | undefined): string => {
  switch (state) {
    case 'open':
      return `block ${block} has an open packet, ${file}. ${openPacketRemedy(block)}`;
    case 'stale': {
      const stale = `block ${block} has a stale packet, ${file}.`;
      if (plan === undefined) return `${stale} This layer has no such block. Move this file away.`;
      return plan.status.kind === 'edited' || closesPacket(plan)
        ? `${stale} Run "${commandText(commands.upgrade)}" to replace or close it.`
        : `${stale} Run "${overwriteCommand(block)}" to add the block again and close the packet, or move this file away.`;
    }
    case 'unknown':
      return `block ${block} has a packet in an unknown state, ${file}. ` +
        `Repair the problems that ${commands.doctor} names, then run "${commandText(commands.upgrade)}".`;
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

/**
 * Read the stored packets and judge each one, with no write. Only the blocks that can have a packet count, so the reads have a
 * bound. `inputsOf` runs only when there is a packet. Null inputs give `unknown`. So does a store folder that fails a check of
 * `upgrade`, and its fault shows with no packet too, because `upgrade` stops there before it writes.
 */
export const readPacketStatus = async (
  deps: Deps, layout: Layout, inputsOf: () => Promise<CurrentInputs | null>,
): Promise<PacketStatus> => {
  const bases = await checkBaseFolders(deps, layout);
  const folders = await checkPacketFolders(deps, layout);
  const faults = [bases, folders].flatMap((folder) => folder.ok ? [] : [faultLine(folder.error)]);
  const closing = folders.ok && folders.value ? await closingLine(deps, layout) : null;
  const reads = [];
  for (const block of mergeBlockNames) reads.push({ block, read: await readPacket(deps, layout, block) });
  const found = reads.some(({ read }) => read.ok && read.value !== null);
  const inputs = faults.length === 0 && found ? await inputsOf() : null;

  const packets: PacketReport[] = [];
  const lines: string[] = closing === null ? [...faults] : [...faults, closing];
  for (const { block, read } of reads) {
    if (!read.ok) {
      packets.push({ block, id: null, state: 'unknown' });
      lines.push(faultLine(read.error));
      continue;
    }
    if (read.value === null) continue;
    const plan = inputs?.blocks.find(({ template }) => template.name === block);
    const state = await stateOf(deps, layout, read.value, plan, inputs);
    packets.push({ block, id: read.value.packet.id, state });
    lines.push(packetLine(block, relative(layout.home, read.value.path), state, plan));
  }
  return { packets, lines: [...new Set(lines)] };
};
