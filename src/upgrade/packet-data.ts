import { join } from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../blocks/managed.js';
import type { DiffLine } from '../blocks/merge-text.js';
import type { FactoryConfig } from '../config/schema.js';
import type { GuardReadState } from '../core/guard-records.js';
import { canonicalRequestText } from '../core/request-hash.js';
import { ok, type Result } from '../core/result.js';
import { blockNames, commandText, dirs, files, mergeBlockNames, mergeLimits, packetApplyOf } from '../names.js';
import type { ApprovalModes } from '../recipes/index.js';

const PACKET_FILE = `${dirs.coordinator}/${files.claudeMd}`;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.number().int().positive();
const block = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine((name) => name !== blockNames.safety);
const body = z.string().max(mergeLimits.maxBytes).refine((text) => Buffer.byteLength(text) <= mergeLimits.maxBytes);
const diffLine = z.strictObject({ kind: z.enum(['equal', 'remove', 'insert']), line: z.string().max(mergeLimits.maxLineBytes) });

const bindingSchema = z.strictObject({
  file: z.literal(PACKET_FILE),
  block,
  template: block.refine((name) => mergeBlockNames.includes(name)),
  from: version,
  to: version,
  markerHash: hash,
  baseHash: hash.nullable(),
  ownerHash: hash,
  newHash: hash,
  inputHash: hash,
});

export type PacketBinding = Readonly<z.infer<typeof bindingSchema>>;

/** Include every binding field in a fixed order, independent of its JSON key order. */
const packetIdOf = (b: PacketBinding): string => sha256Hex(JSON.stringify([
  b.file, b.block, b.template, b.from, b.to, b.markerHash, b.baseHash, b.ownerHash, b.newHash, b.inputHash,
]));

export const draftNameOf = (template: string, id: string): string => `${template}-${id}.md`;

export const packetHowTo = (template: string, id: string): string =>
  `Read these block bodies and the diff. Put only the new body in ${join(dirs.state, dirs.merge, dirs.mergePackets, draftNameOf(template, id))}. ` +
  'One line end at the end of the file is not part of the body. ' +
  `Run "${commandText(packetApplyOf(template))}" to review it.`;

const packetShape = z.strictObject({
  version: z.literal(1),
  id: hash,
  binding: bindingSchema,
  base: body.nullable(),
  owner: body,
  incoming: body,
  diff: z.array(diffLine).max(2 * mergeLimits.maxLines),
  howTo: z.string().max(1_000),
});

/** Apply trusts only the binding. The packet bodies and diff are for the reader of the packet. */
export const applyPacketSchema = packetShape.refine(({ id, binding }) => id === packetIdOf(binding));

export const mergePacketSchema = applyPacketSchema.refine((packet) => {
  const { binding, base, owner, incoming, diff } = packet;
  return binding.baseHash === (base === null ? null : sha256Hex(base)) &&
    (binding.baseHash === null || binding.baseHash === binding.markerHash) &&
    binding.ownerHash === sha256Hex(owner) && binding.newHash === sha256Hex(incoming) &&
    diff.filter(({ kind }) => kind !== 'insert').map(({ line }) => line).join('\n') === owner &&
    diff.filter(({ kind }) => kind !== 'remove').map(({ line }) => line).join('\n') === incoming;
});

export type MergePacket = Readonly<Omit<z.infer<typeof mergePacketSchema>, 'diff' | 'binding'>> & {
  readonly binding: PacketBinding;
  readonly diff: readonly DiffLine[];
};

/** The worst JSON escape takes six bytes. The bodies and diff together hold at most five bodies. */
export const maxPacketBytes = 30 * mergeLimits.maxBytes + 128 * mergeLimits.maxLines;

export const inputHashOf = (
  config: FactoryConfig,
  modes: ApprovalModes,
  guards: Pick<GuardReadState, 'values' | 'record'>,
): Result<string, string> => {
  const { owner: { prefix, ...owner }, ...core } = config.core;
  const text = canonicalRequestText({
    core: { ...core, owner }, recipe: config.recipe, prefixDigest: sha256Hex(prefix),
    modes, guards: guards.values, guardRecord: guards.record,
  });
  return text.ok ? ok(sha256Hex(text.value)) : text;
};

/** Build this from the block and template on disk, not from the packet being checked. */
export const packetBindingOf = (
  block: { readonly name: string; readonly version: number; readonly sha: string; readonly body: string },
  template: { readonly name: string; readonly version: number; readonly body: string },
  base: string | null,
  inputHash: string,
): PacketBinding => ({
  file: PACKET_FILE, block: block.name, template: template.name, from: block.version, to: template.version,
  markerHash: block.sha, baseHash: base === null ? null : sha256Hex(base),
  ownerHash: sha256Hex(block.body), newHash: sha256Hex(template.body), inputHash,
});

export type PacketState = 'open' | 'stale' | 'unknown';

/** All readers use the same match. Null means a reader could not prove the current inputs. */
export const packetStateOf = (packet: MergePacket, current: PacketBinding | null): PacketState =>
  current === null ? 'unknown' : packet.id === packetIdOf(current) ? 'open' : 'stale';

export const mergePacketOf = (
  binding: PacketBinding, base: string | null, owner: string, incoming: string, diff: readonly DiffLine[],
): MergePacket => {
  const id = packetIdOf(binding);
  return { version: 1, id, binding, base, owner, incoming, diff, howTo: packetHowTo(binding.template, id) };
};
