import { usageError, type CliResult } from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import { ok } from '../core/result.js';
import type { RecipeBoard } from '../recipes/entry.js';
import { shown } from './text.js';

/**
 * The stages of an item. The recipe gives the list, and its first stage is the stage of a new item. The core holds no stage
 * word: it reads the list from the recipe data. A stage is display data and never proof.
 */

/** The mark after a stored stage that the list of the recipe does not hold. */
export const UNLISTED_MARK = '*';

/** The stages of the recipe, in order. A recipe with no stage list gives none. */
export const stagesOf = (board: RecipeBoard): readonly string[] => board.stages ?? [];

/** The stage of a new item: the first of the list, or null when the recipe has no stage list. */
export const firstStageOf = (board: RecipeBoard): string | null => stagesOf(board)[0] ?? null;

/** A listed stage, else a usage error (exit 2) that lists the stages. A recipe with no stage list is a usage error too. */
export const requireStage = (board: RecipeBoard, stage: string): CliResult<string> => {
  const stages = stagesOf(board);
  if (stages.length === 0) return usageError('this setup has no stage list');
  if (!stages.includes(stage)) {
    return usageError(`unknown stage ${shown(stage)}; the stages are: ${stages.join(', ')}`);
  }
  return ok(stage);
};

/**
 * A stored stage for a line of output: cleaned for display, as written, and with `UNLISTED_MARK` after it when the list of the
 * recipe does not hold it. The list is the recipe's, and a stored value is data, so an unlisted stage is shown and never refused.
 */
export const stageShown = (board: RecipeBoard, stored: string): string =>
  `${displayLine(stored)}${stagesOf(board).includes(stored) ? '' : UNLISTED_MARK}`;
