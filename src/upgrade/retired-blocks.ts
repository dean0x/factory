import { join, relative } from 'node:path';
import { parseBlocks, removeBlock, verifyBlock, type ParsedBlock } from '../blocks/managed.js';
import { fileOfTarget, readBlocks } from '../blocks/status.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { blockNames, commands, commandText, dirs, files, program, retiredBlockNames, setupBlockNames, setupFileOf } from '../names.js';
import type { Layout } from '../state/layout.js';
import { SETUP_BLOCK_VERSION } from '../templates/index.js';
import type { SetupTexts } from '../templates/types.js';
import type { MovePlan } from './plan.js';

/**
 * A block that a run removes: one that the package does not have now, or a setup block whose setup file has no text. It is in its
 * file, or only the node state still records it (`null`).
 */
export interface RetiredBlock {
  readonly name: string;
  readonly block: ParsedBlock | null;
}

export const isEditedRetired = ({ block }: RetiredBlock): boolean => block !== null && verifyBlock(block) === 'edited';

const isWorkerBlock = (name: string): boolean => name === blockNames.setupWorker;

/** The file that holds the block. Only the setup block of the workers is in the worker file. */
export const fileOfRetired = (layout: Layout, name: string): string =>
  fileOfTarget(layout, isWorkerBlock(name) ? 'workerFile' : 'claudeFile');

/** The same file as a person sees it, written from the factory folder. */
const shownFileOf = (name: string): string =>
  isWorkerBlock(name) ? join(dirs.state, dirs.roles, files.worker) : join(dirs.coordinator, files.claudeMd);

/** A setup block that stays although its setup file has no text. The reason is a part of a sentence. */
export interface KeptSetupBlock {
  readonly name: string;
  readonly reason: string;
}

export interface TextlessSetup {
  readonly removals: readonly RetiredBlock[];
  readonly kept: readonly KeptSetupBlock[];
}

/**
 * The setup blocks whose setup file is not there or has no text. A block with the text that factory wrote goes, with its record. A
 * block that is edited, that has no record or that a newer version wrote stays, because it can hold text of a person. A block file
 * that can not be read gives none, because the check of the other blocks stops the run.
 */
export const planTextlessSetup = async (
  deps: Deps, layout: Layout, texts: SetupTexts, records: Readonly<Record<string, unknown>>, moves: readonly MovePlan[] = [],
): Promise<TextlessSetup> => {
  const removals: RetiredBlock[] = [];
  const kept: KeptSetupBlock[] = [];
  for (const name of setupBlockNames) {
    if ((isWorkerBlock(name) ? texts.worker : texts.coordinator) !== null) continue;
    const path = fileOfRetired(layout, name);
    const file = await readBlocks(deps, moves.find((move) => move.toPath === path)?.fromPath ?? path);
    if (file.kind === 'broken') continue;
    const [block, ...more] = file.kind === 'parsed' ? file.blocks.filter((found) => found.name === name) : [];
    const recorded = Object.hasOwn(records, name);
    if (block === undefined) {
      if (recorded) removals.push({ name, block: null });
    } else if (more.length > 0) kept.push({ name, reason: 'the file holds it twice' });
    else if (verifyBlock(block) === 'edited') kept.push({ name, reason: 'it was edited' });
    else if (!recorded) kept.push({ name, reason: `${dirs.state}/${files.nodeState} gives no record of it` });
    else if (block.version > SETUP_BLOCK_VERSION) kept.push({ name, reason: `a newer version of ${program} wrote it` });
    else removals.push({ name, block });
  }
  return { removals, kept };
};

/** The place of a setup block whose setup file has no text, as a part of a sentence. */
export const textlessPlace = (name: string): string => `in ${shownFileOf(name)}, but ${setupFileOf(name)} has no text`;

export const keptSetupRemedy = (name: string): string =>
  `Delete the block ${name} from ${shownFileOf(name)}, or put your text in ${setupFileOf(name)}.`;

export const removedSetupLine = (name: string, dryRun: boolean): string =>
  `${dryRun ? 'A real run removes' : 'Removed'} the block ${name} from ${shownFileOf(name)}, because ${setupFileOf(name)} has no text.`;

export const keptSetupLine = ({ name, reason }: KeptSetupBlock): string =>
  `The block ${name} is still ${textlessPlace(name)}. It stays, because ${reason}. ${keptSetupRemedy(name)}`;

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

const removalText = (plan: RetiredBlock): string => {
  const { name, block } = plan;
  if (block === null) return `block ${name}: remove its record from ${files.nodeState}`;
  if (setupBlockNames.includes(name)) return `block ${name}: remove it from ${shownFileOf(name)}, because ${setupFileOf(name)} has no text`;
  return `block ${name}: remove it, because the package does not have it now.` +
    (isEditedRetired(plan) ? ` The edited text goes to a new file in ${dirs.state}/${dirs.backups}.` : '');
};

export const retiredBlockLines = (retired: readonly RetiredBlock[]): readonly OutLine[] =>
  retired.map((plan) => ({ level: 'text', text: removalText(plan) }));
