import { join } from 'node:path';
import { sha256Hex } from '../blocks/managed.js';
import { diffText, mergeText } from '../blocks/merge-text.js';
import { asSentence } from '../cli/errors.js';
import { printable, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { shellWord } from '../core/shell-word.js';
import { commands, commandText, dirs, flags, flagText, helpTopics, program, templateFileNames } from '../names.js';
import type { Layout } from '../state/layout.js';
import type { TemplateFile } from '../templates/index.js';
import { readSaveText } from './apply.js';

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
  | { readonly action: 'merge'; readonly original: string; readonly text: string }
  | { readonly action: 'conflict'; readonly original: string; readonly text: string; readonly skipped: readonly string[] }
);

const bodyOf = (text: string): string => text.endsWith('\n') ? text.slice(0, -1) : text;
const pathOf = (template: TemplateFile): string => join(dirs.state, template.path);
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
  if (owner.includes('\r')) return skip(`${path} has CR line ends. Use LF line ends to merge it. ${overwriteRemedy(name)}`);
  if (options.tree) {
    const home = printable(shellWord(layout.home));
    return skip(`${path} was edited, so ${program} keeps it. Run "${commandText(commands.upgrade)} ${flagText(flags.home)} ${home}" to check for a merge.`);
  }
  const merged = mergeText(base, owner, incoming);
  if (!merged.ok) {
    const limit = merged.error.kind === 'over-work' ? 'edit limit' : 'text limits';
    return skip(`${path} exceeds the merge ${limit}. ${overwriteRemedy(name)}`);
  }
  const lf = original.endsWith('\n') ? '\n' : '';
  if (merged.value.kind === 'clean') return { action: 'merge', template, original, text: merged.value.text + lf };
  const { ownerText } = merged.value;
  const changes = diffText(base, incoming);
  if (!changes.ok) return skip(`${path} exceeds the merge limits. ${overwriteRemedy(name)}`);
  const written = new Set(ownerText.split('\n'));
  const skipped = changes.value.flatMap(({ kind, line }) => {
    if (line.trim() === '') return [];
    if (kind === 'insert' && !written.has(line)) return [`+ ${line}`];
    if (kind === 'remove' && written.has(line)) return [`- ${line}`];
    return [];
  });
  return skipped.length === 0
    ? { action: 'merge', template, original, text: ownerText + lf }
    : { action: 'conflict', template, original, text: ownerText + lf, skipped };
};

export const planTemplateFiles = async (
  deps: Deps, layout: Layout, files: readonly TemplateFile[], options: TemplatePlanOptions,
): Promise<{ readonly plans: readonly TemplateFilePlan[]; templateLines(backupPath?: string): readonly OutLine[] }> => {
  const plans: TemplateFilePlan[] = [];
  for (const file of files) plans.push(await planFile(deps, layout, file, options));
  const templateLines = (backupPath?: string): readonly OutLine[] => plans.flatMap((plan): OutLine[] => {
    if (plan.action !== 'merge' && plan.action !== 'conflict') return [];
    const path = pathOf(plan.template);
    const backup = backupPath === undefined ? '' : ` The backup is in ${join(backupPath, path)}.`;
    if (plan.action === 'merge') return [{ level: 'warn', text: `Read ${path} after the merge.${backup}` }];
    return [{ level: 'warn', text: [...plan.skipped,
      `${path} has a conflict. Factory kept your edits.${backup} ${overwriteRemedy(plan.template.name)}`,
    ].join('\n') }];
  });
  return { plans, templateLines };
};
