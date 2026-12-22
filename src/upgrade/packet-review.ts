import { relative } from 'node:path';
import { parseBlocks, sha256Hex, type ParsedBlock } from '../blocks/managed.js';
import { diffText } from '../blocks/merge-text.js';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import { removedByDisplay, visibleLine } from '../cli/output.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { commandText, files, mergeLimits, roles, type PacketApplyCommand } from '../names.js';
import type { Layout } from '../state/layout.js';
import { plainSetupText } from '../state/setup-text.js';
import type { PacketDraft } from './merge-store.js';

/** The last line end closes the draft file, as editors write it. A block body has none, so it is not part of the body. */
export const draftBodyOf = (layout: Layout, draft: PacketDraft, command: PacketApplyCommand): CliResult<string> => {
  const path = relative(layout.home, draft.path);
  const plain = plainSetupText(path, draft.text, command);
  if (plain.ok && !removedByDisplay(plain.value)) return ok(plain.value.replace(/\n$/, ''));
  const line = draft.text.replace(/\r\n?/g, '\n').split('\n').findIndex((text) =>
    removedByDisplay(text) || !plainSetupText(path, text, command).ok);
  return safetyRefusal(`${path}: line ${line + 1} is not plain body text`,
    `Remove marker lines, control characters and hidden characters. Then run "${commandText(command)}" again.`);
};

/** True when the new file text changes only the body and the bound name of this block. A text that does not parse gives false. */
export const changesOnlyBlock = (original: string, composed: string, block: ParsedBlock, name: string, body: string): boolean => {
  const before = parseBlocks(original);
  const after = parseBlocks(composed);
  if (!before.ok || !after.ok || before.value.length !== after.value.length) return false;
  const index = before.value.findIndex(({ start }) => start === block.start);
  const target = after.value[index];
  return target !== undefined && target.body === body &&
    after.value.every((entry, i) => entry.name === (i === index ? name : before.value[i]?.name)) &&
    original.slice(0, block.start) === composed.slice(0, target.start) && original.slice(block.end) === composed.slice(target.end);
};

export const packetReviewOf = (
  draft: PacketDraft, owner: string, incoming: string, body: string, command: PacketApplyCommand,
): CliResult<{ readonly lines: readonly string[]; readonly newLines: number; readonly count: string }> => {
  const known = new Set([...owner.split('\n'), ...incoming.split('\n')]);
  let newLines = 0;
  for (const [index, line] of body.split('\n').entries()) {
    if (known.has(line)) continue;
    if (line.startsWith('@')) return safetyRefusal(`line ${index + 1} of the draft file starts with @ and is new`,
      `Remove that line. Then run "${commandText(command)}" again.`);
    newLines += 1;
  }

  const tooLarge = () => safetyRefusal(`the review exceeds the display limit. Draft hash: ${sha256Hex(draft.text)}`,
    `Read the draft with "cat -- ${visibleLine(shellWord(draft.path))}". Shorten it, then run "${commandText(command)}" again.`);
  const diff = diffText(owner, body);
  const ordered = diff.ok ? diff.value : diff.error.kind === 'over-work' ? diff.error.fullDiff : null;
  if (ordered === null) return tooLarge();
  const prefixes = { equal: '  ', remove: '- ', insert: '+ ' } as const;
  const count = `${newLines} new ${newLines === 1 ? 'line' : 'lines'} not in either input.`;
  const lines = [...ordered.map(({ kind, line }) =>
    `${prefixes[kind]}${kind === 'insert' && !known.has(line) ? '[new] ' : ''}${visibleLine(line)}`), count];
  return Buffer.byteLength(lines.join('\n')) > mergeLimits.maxReviewBytes ? tooLarge() : ok({ lines, newLines, count });
};

const checkTexts = {
  'packet-binding': 'the packet binding',
  'draft-text': 'the draft text',
  'block-order': 'the block order',
  'packet-files': 'the packet and draft files',
  'owner-prefix': `the ${roles.owner} prefix`,
  'guard-text': 'the required guard text',
  'state-repo': 'the state repo and its Git identity',
  'state-changes': `the staged changes, ${files.nodeState} changes and program keys of the state repo`,
} as const;

export type ApplyCheck = keyof typeof checkTexts;

/** The checks that an apply made, and the checks that an off guard kept out of it. */
export interface ApplyChecks {
  readonly ran: readonly ApplyCheck[];
  readonly off: readonly { readonly guard: string; readonly checks: readonly ApplyCheck[] }[];
}

/** One line for the checks that ran, and one line for each guard that turned a check off. */
export const applyCheckLines = ({ ran, off }: ApplyChecks): readonly string[] => {
  const textOf = (checks: readonly ApplyCheck[]): string => checks.map((check) => checkTexts[check]).join(', ');
  return [
    `This apply checked: ${textOf(ran)}.`,
    ...off.map(({ guard, checks }) => `The guard ${guard} is off, so this apply did not check: ${textOf(checks)}.`),
  ];
};
