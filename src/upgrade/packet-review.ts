import { join, relative } from 'node:path';
import { parseBlocks, sha256Hex, type ParsedBlock } from '../blocks/managed.js';
import { diffText } from '../blocks/merge-text.js';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import { removedByDisplay, visibleLine, wrapText } from '../cli/output.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { commandText, commands, dirs, files, maxDisplayWidth, mergeLimits, overwriteCommand, roles, type PacketApplyCommand } from '../names.js';
import type { Layout } from '../state/layout.js';
import { plainSetupText } from '../state/setup-text.js';
import type { PacketDraft } from './merge-store.js';
import { importLinesOf } from './packet-imports.js';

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

const prefixes = { equal: '  ', remove: '- ', insert: '+ ' } as const;
const NEW_MARK = '+ [new] ';
const CONTINUED = '> ';
const MIN_REVIEW_WIDTH = NEW_MARK.length + CONTINUED.length + 2;

const reviewRows = (mark: string, text: string, width: number): readonly string[] => {
  const visible = visibleLine(text);
  const cells = /[^ -~]/u.test(visible) ? 2 : 1;
  return wrapText(visible, Math.floor((width - mark.length - CONTINUED.length) / cells))
    .map((row, index) => `${mark}${index === 0 ? '' : CONTINUED}${row}`);
};

const newCount = (count: number): string => `${count} new ${count === 1 ? 'line' : 'lines'} not in either input.`;
const packageCount = (count: number): string => `${count} package ${count === 1 ? 'line is' : 'lines are'} not in the draft.`;
const overLimit = (rows: readonly string[]): boolean => Buffer.byteLength(rows.join('\n')) > mergeLimits.maxReviewBytes;

const sizeRefusal = (draft: PacketDraft, block: ParsedBlock, width: number, command: PacketApplyCommand): CliResult<never> => {
  const hash = `Draft hash: ${sha256Hex(draft.text)}`;
  const read = `Read the draft with "cat -- ${visibleLine(shellWord(draft.path))}".`;
  // Use the shortest count lines. The count in another draft can take less space.
  const owner = block.body === '' ? [] : block.body.split('\n').flatMap((line) => reviewRows(prefixes.equal, line, width));
  if (!overLimit([...owner, newCount(1), packageCount(1)])) return safetyRefusal(`the review exceeds the display limit. ${hash}`,
    `${read} Shorten it, then run "${commandText(command)}" again.`);
  const file = join(dirs.coordinator, files.claudeMd);
  const backup = join(dirs.state, dirs.backups, `<time>-block-${block.name}.md`);
  return safetyRefusal(`the block in ${file} is over the display limit, so no draft can pass. ${hash}`,
    `${read} Shorten the block in ${file} and run "${commandText(commands.upgrade)}". ` +
    `Or run "${overwriteCommand(block.name)}" to replace the block and keep the old text in ${backup}.`);
};

interface ReviewInput {
  readonly block: ParsedBlock;
  readonly prefix: string;
  readonly incoming: string;
  readonly body: string;
}

export const packetReviewOf = (
  draft: PacketDraft, { block, prefix, incoming, body }: ReviewInput, command: PacketApplyCommand, columns: number,
): CliResult<{ readonly lines: readonly string[]; readonly newLines: number; readonly counts: readonly string[] }> => {
  const width = Math.min(columns, maxDisplayWidth);
  if (width < MIN_REVIEW_WIDTH) return safetyRefusal('the terminal is too narrow for a marked review',
    `Make the terminal window wider. Then run "${commandText(command)}" again.`);
  const packageLines = incoming.split('\n');
  const known = new Set([...block.body.split('\n'), ...packageLines]);
  const draftLines = body === '' ? [] : body.split('\n');
  const imports = importLinesOf(prefix, draftLines);
  let newLines = 0;
  for (const [index, line] of draftLines.entries()) {
    if (known.has(line)) continue;
    if (imports.has(index)) return safetyRefusal(`line ${index + 1} of the draft file is new and has an @ import`,
      `Remove the import or put it in code marks. Then run "${commandText(command)}" again.`);
    newLines += 1;
  }

  const draftText = new Set(draftLines);
  const missing = packageLines.filter((line) => line.trim() !== '' && !draftText.has(line)).length;
  const counts = [newCount(newLines), packageCount(missing)];
  const diff = diffText(block.body, body);
  const ordered = diff.ok ? diff.value : diff.error.kind === 'over-work' ? diff.error.fullDiff : null;
  if (ordered === null) return sizeRefusal(draft, block, width, command);
  const lines = [...ordered.flatMap(({ kind, line }) =>
    reviewRows(kind === 'insert' && !known.has(line) ? NEW_MARK : prefixes[kind], line, width)), ...counts];
  return overLimit(lines) ? sizeRefusal(draft, block, width, command) : ok({ lines, newLines, counts });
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
