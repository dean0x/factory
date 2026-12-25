import type { BlockSpec } from '../blocks/managed.js';
import type { RecipeEntry } from '../recipes/index.js';

/** The file that holds a managed block. */
export type BlockTarget = 'claudeFile' | 'workerFile';

export interface BlockTemplate extends BlockSpec {
  readonly target: BlockTarget;
}

/**
 * The texts that a person writes in the setup folder and shares, as they go into a block: the line ends are LF, and a
 * file that is absent or empty gives null, which renders no block.
 */
export interface SetupTexts {
  readonly coordinator: string | null;
  readonly worker: string | null;
}

/** What the text of the managed blocks of a node depends on: the recipe, the layer, the id of the node and the setup texts. */
export interface BlockInput {
  readonly recipe: RecipeEntry;
  readonly layer: number;
  /**
   * The layer of the node that holds the worker block, when `layer` is set to the worker layer to pick the worker role.
   * The worker text names the session that it reports to by this layer. It is absent when the input is the input of a node.
   */
  readonly holderLayer?: number | undefined;
  /** The id of the node. The session of the coordinator has this name, and the session of a worker has `<node id>_<worker id>`. */
  readonly nodeId: string;
  readonly setup: SetupTexts;
}
