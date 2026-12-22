import { relative } from 'node:path';
import { sha256Hex } from '../blocks/managed.js';
import { diffText } from '../blocks/merge-text.js';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import { removedByDisplay, visibleLine } from '../cli/output.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { commandText, mergeLimits, type PacketApplyCommand } from '../names.js';
import type { Layout } from '../state/layout.js';
import { plainSetupText } from '../state/setup-text.js';
import type { PacketDraft } from './merge-store.js';

export const draftBodyOf = (layout: Layout, draft: PacketDraft, command: PacketApplyCommand): CliResult<string> => {
  const path = relative(layout.home, draft.path);
  const plain = plainSetupText(path, draft.text, command);
  if (plain.ok && !removedByDisplay(plain.value)) return plain;
  const line = draft.text.replace(/\r\n?/g, '\n').split('\n').findIndex((text) =>
    removedByDisplay(text) || !plainSetupText(path, text, command).ok);
  return safetyRefusal(`${path}: line ${line + 1} is not plain body text`,
    `Remove marker lines, control characters and hidden characters. Then run "${commandText(command)}" again.`);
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
