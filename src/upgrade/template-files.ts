import { join } from 'node:path';
import { sha256Hex } from '../blocks/managed.js';
import { diffText, mergeText } from '../blocks/merge-text.js';
import { asSentence, failure, type CliResult } from '../cli/errors.js';
import { displayLine, printable, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { readStateIndex, sameEntry, stateBlobId, type StateReadyOptions, type StateRepoReady } from '../core/git.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { blockMergeActions, commands, commandText, dirs, flags, flagText, helpTopics, program, roles, templateFileNames } from '../names.js';
import type { Layout } from '../state/layout.js';
import type { TemplateFile } from '../templates/index.js';
import { changedDuringRun, readSaveText } from './apply.js';

export interface TemplatePlanOptions {
  readonly records: Readonly<Record<string, number>>;
  readonly overwrite: ReadonlySet<string>;
  readonly sourceSchema: number;
  readonly tree: boolean;
}

export type TemplateFilePlan = { readonly template: TemplateFile } & (
  | { readonly action: 'current' | 'owner-text' }
  | { readonly action: 'absent' | 'keep' | 'skip'; readonly line: OutLine }
  | { readonly action: 'replace'; readonly original: string | null; readonly text: string }
  | { readonly action: typeof blockMergeActions.merge; readonly original: string; readonly text: string }
  | { readonly action: 'conflict'; readonly original: string; readonly text: string; readonly skipped: readonly string[] }
);

const bodyOf = (text: string): string => text.endsWith('\n') ? text.slice(0, -1) : text;
const lineCounts = (text: string): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (line.trim() !== '') counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
};
const pathOf = (template: TemplateFile): string => join(dirs.state, template.path);
const pathSurvivesDisplay = (path: string): boolean => path === displayLine(path, Infinity);
const GO_TO_FOLDER = `Go to the folder of this ${roles.node}.`;
const overwriteRemedy = (name: string): string =>
  `Run "${commandText(commands.upgrade)} ${flagText(flags.overwrite)} ${name}" to take the package text.`;

const planFile = async (deps: Deps, layout: Layout, template: TemplateFile, options: TemplatePlanOptions): Promise<TemplateFilePlan> => {
  const { name, version, text, oldHashes } = template;
  const path = pathOf(template);
  const skip = (text: string): TemplateFilePlan => ({ action: 'skip', template, line: { level: 'warn', text } });
  const read = await readSaveText(deps, layout.home, join(layout.stateDir, template.path));
  if (!read.ok) {
    const remedy = read.error.hint ?? 'Use a plain UTF-8 file within the size limit, then try again.';
    return skip(`${path}: ${asSentence(read.error.message)} ${remedy}`);
  }
  const original = read.value;
  const owner = bodyOf(original ?? '');
  const incoming = bodyOf(text);
  const bases = template.bases.map(bodyOf);
  const record = options.records[name];
  const current = original !== null && bodyOf(original.replaceAll('\r\n', '\n')) === incoming;
  const match = original === null ? 0 : bases.lastIndexOf(owner) + 1;
  const from = Math.max(record ?? 1, current ? version : match);
  const base = from < version ? bases[from - 1] : undefined;
  if (from > version) return skip(`${path} has a record for version ${from}. Install a newer package that has this version.`);
  if (from < version && base === undefined) return skip(`${path}: no text for version ${from}. Install a package that has this version.`);
  if (current) return { action: 'current', template };
  if (options.overwrite.has(name)) return { action: 'replace', template, original, text };
  if (original === null) return { action: 'absent', template, line: { level: 'text', text: `${path} is absent.` } };
  if ((record === undefined && oldHashes.includes(sha256Hex(`${owner}\n`))) || owner === base) {
    return { action: 'replace', template, original, text };
  }
  if (options.sourceSchema === 1 && name === templateFileNames.roadmapsReadme) {
    return { action: 'keep', template, line: { level: 'warn', text:
      `${path} was edited, so ${program} keeps it. It can hold old names: run "${commandText(commands.help)} ${helpTopics.words}" for the current names.`,
    } };
  }
  if (base === undefined) return { action: 'owner-text', template };
  if (options.tree) {
    const remedy = pathSurvivesDisplay(layout.home)
      ? `Run "${commandText(commands.upgrade)} ${flagText(flags.home)} ${printable(shellWord(layout.home))}" to check for a merge.`
      : `${GO_TO_FOLDER} Then run "${commandText(commands.upgrade)}" to check for a merge.`;
    return { action: 'keep', template, line: { level: 'warn', fullWidth: true, text:
      `${path} was edited, so ${program} keeps it. ${remedy}`,
    } };
  }
  if (owner.includes('\r')) return skip(`${path} has CR line ends. Use LF line ends to merge it. ${overwriteRemedy(name)}`);
  const merged = mergeText(base, owner, incoming);
  const changes = diffText(base, incoming);
  if (!merged.ok || !changes.ok) {
    const limit = !merged.ok && merged.error.kind === 'over-work' ? 'edit limit' : 'text limits';
    return skip(`${path} exceeds the merge ${limit}. ${overwriteRemedy(name)}`);
  }
  const merge = merged.value;
  const result = merge.kind === 'clean' ? merge.text : merge.ownerText;
  const baseCounts = lineCounts(base);
  const ownerCounts = lineCounts(owner);
  const packageCounts = lineCounts(incoming);
  const resultCounts = lineCounts(result);
  const keepOwner = [...ownerCounts].some(([line, count]) =>
    (resultCounts.get(line) ?? 0) < Math.min(count, packageCounts.get(line) ?? 0));
  const hunks = (merge.kind === 'clean' ? [] : merge.hunks).map(({ start, end, owner: lines }) =>
    ({ start, end, lines: new Set(lines) }));
  const skipped: string[] = [];
  let position = 0;
  let index = 0;
  for (const { kind, line } of changes.value) {
    const at = position;
    if (kind !== 'insert') position += 1;
    if (kind === 'equal' || line.trim() === '') continue;
    const packaged = packageCounts.get(line) ?? 0;
    const owned = ownerCounts.get(line) ?? 0;
    const removed = packaged < (baseCounts.get(line) ?? 0);
    if (keepOwner) {
      if (kind === 'insert') skipped.push(`+ ${line}`);
      else if (removed && owned > packaged) skipped.push(`- ${line}`);
      continue;
    }
    for (; index < hunks.length && (hunks[index]?.end ?? at) < at;) index += 1;
    const hunk = hunks[index];
    if (hunk === undefined || at < hunk.start) continue;
    const written = resultCounts.get(line) ?? 0;
    if (kind === 'insert' && written < packaged) skipped.push(`+ ${line}`);
    if (kind === 'remove' && at < hunk.end && written > packaged && (removed || written > owned) && hunk.lines.has(line)) {
      skipped.push(`- ${line}`);
    }
  }
  const updated = keepOwner ? original : result + (original.endsWith('\n') ? '\n' : '');
  return skipped.length === 0
    ? { action: blockMergeActions.merge, template, original, text: updated }
    : { action: 'conflict', template, original, text: updated, skipped };
};

export const planTemplateFiles = async (
  deps: Deps, layout: Layout, files: readonly TemplateFile[], options: TemplatePlanOptions,
): Promise<{ readonly plans: readonly TemplateFilePlan[]; templateLines(backupPath?: string): readonly OutLine[] }> => {
  const plans = await Promise.all(files.map((file) => planFile(deps, layout, file, options)));
  const templateLines = (backupPath?: string): readonly OutLine[] => plans.flatMap((plan): OutLine[] => {
    if (plan.action !== blockMergeActions.merge && plan.action !== 'conflict') return [];
    const path = pathOf(plan.template);
    const backup = backupPath === undefined ? '' : ` The backup is in ${join(backupPath, path)}.`;
    if (plan.action === blockMergeActions.merge) return [{ level: 'warn', text: `Read ${path} after the merge.${backup}` }];
    return [{ level: 'warn', text: [...plan.skipped,
      `${path} has a conflict. Your edits stay. The package lines above were skipped.${backup} ${overwriteRemedy(plan.template.name)}`,
    ].join('\n') }];
  });
  return { plans, templateLines };
};

export type TemplateFileChange = Extract<TemplateFilePlan, { readonly original: string | null }>;

const templateEditHint = (stateDir: string, path: string, absent: boolean, staged: boolean): string => {
  const absolute = pathSurvivesDisplay(stateDir);
  const git = `git -C ${shellWord(absolute ? stateDir : dirs.state)} --work-tree=.`;
  const file = shellWord(path);
  const commit = `${git} commit -m 'Keep my edit' -- ${file}`;
  const add = absent ? '' : `${git} add -f -- ${file} && `;
  return (absolute ? '' : `${GO_TO_FOLDER} `) + (staged
    ? `Review the staged edit with "${git} diff --cached -- ${file}". Commit or remove the staged edit first.`
    : `Run "${add}${commit}".`);
};

const tryUpgradeAgain = (overwrite: readonly string[]): string =>
  ` Then run "${commandText(commands.upgrade)}${overwrite.map((name) => ` ${flagText(flags.overwrite)} ${name}`).join('')}" again.`;

export const templateFileReadyHint = (
  stateDir: string, templates: readonly TemplateFile[], overwrite: readonly string[], onOpenEdit?: (notice: string) => void,
): NonNullable<StateReadyOptions['dirtyHint']> => (entries, message) => {
  // A staged removal can hide a recreated file that Git ignores. A rename or copy can also name another path.
  if (entries.some(({ path, index, tree }) => !templates.some((file) => file.path === path) ||
    ['D', 'R', 'C'].includes(index) || ['R', 'C'].includes(tree))) return undefined;
  const hint = entries.map(({ path, index, tree }) => templateEditHint(stateDir, path, tree === 'D', index !== ' ' && index !== '?' && tree !== ' '))
    .join(' ') + tryUpgradeAgain(overwrite);
  onOpenEdit?.(`${message}. ${hint}`);
  return hint;
};

/** Check the plan and the last state commit before the run prepares any writes. */
export const checkTemplateFileBytes = async (
  deps: Deps, layout: Layout, changes: readonly TemplateFileChange[], ready: StateRepoReady,
  overwrite: readonly string[], onOpenEdit?: (notice: string) => void,
): Promise<CliResult<void>> => {
  for (const { template, original } of changes) {
    const current = await readSaveText(deps, layout.home, join(layout.stateDir, template.path));
    if (!current.ok) return current;
    if (current.value !== original) return changedDuringRun(pathOf(template), commands.upgrade);
  }
  const blobs = await Promise.all(changes.map(async ({ template, original }) => ({
    template, id: original === null ? ok(null) : await stateBlobId(deps, layout.stateDir, original, false),
  })));
  for (const { template, id } of blobs) {
    if (!id.ok) return failure(`${pathOf(template)}: ${id.error.message}`);
    const old = ready.oldEntries.get(template.path);
    if ((old?.id ?? null) === id.value) continue;
    const index = await readStateIndex(deps, layout.stateDir, [template.path]);
    if (!index.ok) return failure(`${pathOf(template)}: ${index.error.message}`);
    const staged = index.value.get(template.path);
    const hint = templateEditHint(layout.stateDir, template.path, id.value === null,
      !sameEntry(staged, old) && (staged?.id ?? null) !== id.value) + tryUpgradeAgain(overwrite);
    const message = `${pathOf(template)} has uncommitted changes`;
    onOpenEdit?.(`${message}. ${hint}`);
    return failure(message, hint);
  }
  return ok(undefined);
};
