import { renderBlock } from '../../src/blocks/managed.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { blockNames } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { blockInputOf, blockTemplatesFor, fileTemplates } from '../../src/templates/index.js';
import type { BlockInput, BlockTarget, BlockTemplate, SetupTexts } from '../../src/templates/types.js';

/** The software recipe, the first recipe of the package. */
export const [softwareRecipe] = recipes;

/** No setup text: no setup block. */
export const noSetupTexts: SetupTexts = { coordinator: null, worker: null };

/** The setup texts that `init` writes. */
export const initSetupTexts: SetupTexts = {
  coordinator: fileTemplates.setupCoordinator,
  worker: fileTemplates.setupWorker,
};

/** The input of the blocks of a node on this layer, with sample values. `overrides` change single parts. */
export const blockInput = (layer: number, overrides: Partial<Omit<BlockInput, 'layer'>> = {}): BlockInput => ({
  recipe: softwareRecipe,
  layer,
  nodeId: 'demo',
  setup: noSetupTexts,
  ...overrides,
});

/** The managed blocks of a node that `init` made on this layer, with the setup texts. */
export const freshBlocks = (layer: number): readonly BlockTemplate[] =>
  blockTemplatesFor(blockInput(layer, { setup: initSetupTexts }));

/** The text of `coordinator/CLAUDE.md` as the package renders it for this config and these setup texts. Default: no setup text. */
export const claudeFileText = (config: FactoryConfig, texts: SetupTexts = noSetupTexts): string => fileTextOf('claudeFile', config, texts);

/** The text of `.factory/roles/worker.md` as the package renders it for this config and these setup texts. */
export const workerFileText = (config: FactoryConfig, texts: SetupTexts): string => fileTextOf('workerFile', config, texts);

/** The coordinator file of an earlier package with the same versions: the coordinator block is intact, and its text is another one. */
export const olderClaudeFileText = (config: FactoryConfig): string =>
  textOfBlocks('claudeFile', blockTemplatesFor(blockInputOf(config, noSetupTexts))
    .map((template) => (template.name === blockNames.coordinator ? { ...template, body: 'Older text of the package.' } : template)));

const fileTextOf = (target: BlockTarget, config: FactoryConfig, texts: SetupTexts): string =>
  textOfBlocks(target, blockTemplatesFor(blockInputOf(config, texts)));

const textOfBlocks = (target: BlockTarget, templates: readonly BlockTemplate[]): string => {
  const blocks = templates
    .filter((template) => template.target === target)
    .map((template) => {
      const rendered = renderBlock(template);
      if (!rendered.ok) throw new Error(rendered.error.message);
      return rendered.value;
    });
  return `${blocks.join('\n\n')}\n`;
};

/** The managed blocks of a node on layer 1 that `init` made. */
export const layer1Blocks: readonly BlockTemplate[] = freshBlocks(1);

/** The managed blocks of a node on layer 2 that `init` made. */
export const layer2Blocks: readonly BlockTemplate[] = freshBlocks(2);

const plainLayer1: readonly BlockTemplate[] = blockTemplatesFor(blockInput(1));
const plainLayer2: readonly BlockTemplate[] = blockTemplatesFor(blockInput(2));

/**
 * Every core block of the package once, for the style tests. A block
 * whose text differs between layer 1 and layer 2 (the worker block) is listed once for each text.
 */
export const allBlocks: readonly BlockTemplate[] = [
  ...plainLayer1,
  ...plainLayer2.filter((block) => !plainLayer1.some((known) => known.name === block.name && known.body === block.body)),
];
