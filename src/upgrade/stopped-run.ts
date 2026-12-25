import { join, relative } from 'node:path';
import { linesOutsideBlocks, parseBlocks, verifyBlock } from '../blocks/managed.js';
import type { CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { requireGitAccepts, stateBlobTextOf, stateEntriesAt, stateHeadOf } from '../core/git.js';
import { ok } from '../core/result.js';
import { isRecord } from '../migrate/inspect.js';
import { blockNames, dirs, files, maxFileBytes, retiredBlockNames, stateKeys } from '../names.js';
import type { Layout } from '../state/layout.js';
import type { BlockTemplate } from '../templates/types.js';
import { newestBackup, readSaveText, type NewFile } from './apply.js';
import type { TemplateFilePlan } from './template-files.js';

/** The parsed value, or null for a text that is not a JSON mapping. */
const mappingOf = (text: string): Readonly<Record<string, unknown>> | null => {
  try {
    const raw: unknown = JSON.parse(text);
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
};

/** A node state without its block versions, for a compare. */
const withoutBlocks = (text: string): string => {
  const { [stateKeys.blocks]: _blocks, ...rest } = mappingOf(text) ?? {};
  return JSON.stringify(rest);
};

/** True when a node state with this text records a retired block. */
const recordsRetired = (text: string | null): boolean => {
  const blocks = mappingOf(text ?? '')?.[stateKeys.blocks];
  return isRecord(blocks) && retiredBlockNames.some((name) => Object.hasOwn(blocks, name));
};

/** Each run that removes a retired block first makes a backup that records it. A node with no such backup needs no read of git. */
const backupRecordsRetired = async (deps: Deps, layout: Layout): Promise<boolean> => {
  const newest = await newestBackup(deps, layout.home);
  if (newest === null) return false;
  const node = await readSaveText(deps, layout.home, join(newest, dirs.state, files.nodeState));
  return node.ok && recordsRetired(node.value);
};

/** True when the worker file differs from its last commit only by the current package blocks. */
const isPackageWorkerText = (text: string, committed: string, templates: readonly BlockTemplate[]): boolean => {
  const now = parseBlocks(text);
  const old = parseBlocks(committed);
  if (!now.ok || !old.ok) return false;
  const outside = [linesOutsideBlocks(text, now.value), linesOutsideBlocks(committed, old.value)].map((lines) => lines.join('\n'));
  if (outside[0] !== outside[1] || new Set(now.value.map(({ name }) => name)).size !== now.value.length) return false;
  // Only the setup block can go when the setup file has no text.
  if (old.value.some(({ name }) => name !== blockNames.setupWorker && !now.value.some((block) => block.name === name))) return false;
  return now.value.every((block) =>
    (verifyBlock(block) !== 'edited' && templates.some(({ target, name, version, body }) =>
      target === 'workerFile' && name === block.name && version === block.version && body === block.body)) ||
    old.value.some(({ name, version, sha, body }) =>
      name === block.name && version === block.version && sha === block.sha && body === block.body));
};

/**
 * The state files that an upgrade wrote before it stopped, and that no commit holds. The last commit shows the stop: it still records a
 * retired block. Each file has the text that is on disk now, so the run commits it and changes no byte. A file that holds an edit
 * other than the text of the package is left out. A node state that differs in more than the block versions gives no file.
 */
export const stoppedRunFiles = async (
  deps: Deps, layout: Layout, nodeText: string | null, templates: readonly BlockTemplate[], templateFiles: readonly TemplateFilePlan[],
): Promise<CliResult<readonly NewFile[]>> => {
  if (nodeText === null || !(await backupRecordsRetired(deps, layout))) return ok([]);
  const accepted = await requireGitAccepts(deps, layout.stateDir);
  if (!accepted.ok) return accepted;
  const head = await stateHeadOf(deps, layout.stateDir);
  if (!head.ok) return head;
  if (head.value === null) return ok([]);
  const committedText = async (path: string): Promise<CliResult<string | null>> => {
    const entries = await stateEntriesAt(deps, layout.stateDir, path);
    if (!entries.ok) return entries;
    const [entry] = entries.value;
    if (entry === undefined || entry.kind !== 'blob' || entry.size === null || entry.size > maxFileBytes) return ok(null);
    return stateBlobTextOf(deps, layout.stateDir, entry.id);
  };
  const node = await committedText(files.nodeState);
  if (!node.ok) return node;
  if (node.value === null || !recordsRetired(node.value) || withoutBlocks(nodeText) !== withoutBlocks(node.value)) return ok([]);

  const candidates: { readonly path: string; readonly accepts: (text: string, old: string) => boolean }[] = [
    { path: files.nodeState, accepts: (text) => text === nodeText },
    { path: relative(layout.stateDir, layout.workerMd), accepts: (text, old) => isPackageWorkerText(text, old, templates) },
    ...templateFiles.flatMap((plan) => plan.action === 'current'
      ? [{ path: plan.template.path, accepts: (text: string) => text === plan.currentText }] : []),
  ];
  const result: NewFile[] = [];
  for (const { path, accepts } of candidates) {
    const full = join(layout.stateDir, path);
    const text = await readSaveText(deps, layout.home, full);
    if (!text.ok) return text;
    const old = await committedText(path);
    if (!old.ok) return old;
    if (text.value === null || old.value === null || text.value === old.value || !accepts(text.value, old.value)) continue;
    result.push({ path: full, text: text.value, expected: text.value });
  }
  return ok(result);
};
