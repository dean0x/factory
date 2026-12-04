import type { RecipeBoard } from '../entry.js';
import { softwareQueueKey } from './words.js';

/** The stages of an item on the software board, in order. A new item gets the first one. */
export const softwareStages = ['ticket', 'planning', 'plan-review', 'plan-approved', 'building', 'review', 'fixes', 'merged', 'released'] as const;

type SoftwareStage = (typeof softwareStages)[number];

/** The stage that the record check sets on an item whose PR is merged. */
export const mergedStage = 'merged' satisfies SoftwareStage;

/**
 * The stages that only a flow sets, each with the name of its flow. The merge flow and the release flow set them, and no
 * board command does. The key of each entry must be a listed stage.
 */
const softwareFlowOnly = {
  merged: 'merge flow',
  released: 'release flow',
} as const satisfies Partial<Record<SoftwareStage, string>>;

/** The board data of the software recipe: the merge word is the queue key. */
export const softwareBoard: RecipeBoard = {
  queueKey: softwareQueueKey,
  stages: softwareStages,
  flowOnly: softwareFlowOnly,
  ownerGate: { stage: 'plan-review', next: 'plan-approved', back: 'planning' } satisfies Record<string, SoftwareStage>,
};
