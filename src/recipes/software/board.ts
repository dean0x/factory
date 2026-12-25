import type { RecipeBoard } from '../entry.js';
import { softwareQueueKey } from './words.js';

/** The stages of an item on the software board, in order. A new item gets the first one. */
export const softwareStages = ['ticket', 'planning', 'plan-review', 'plan-approved', 'building', 'review', 'fixes', 'merged', 'released'] as const;

type SoftwareStage = (typeof softwareStages)[number];

/** The stage that the record check sets on an item whose PR is merged. */
export const mergedStage = 'merged' satisfies SoftwareStage;

/** The board data of the software recipe: the merge word is the queue key. */
export const softwareBoard: RecipeBoard = {
  queueKey: softwareQueueKey,
  stages: softwareStages,
};
