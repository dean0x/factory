import { COORDINATOR_LAYER, WORKER_LAYER, type FactoryConfig } from '../config/schema.js';
import type { BlockRename } from '../migrate/files.js';
import { blockNames, templateFileNames } from '../names.js';
import { stateRel } from '../state/layout.js';
import type { RecipeEntry } from '../recipes/index.js';
import { CONTEXT_LINES, WORKER_CONTEXT_LINES } from './context.js';
import { PROFILE_INDEX_LINES, PROFILE_README_LINES, PROFILE_README_V1_LINES, PROFILE_README_V2_LINES } from './decision-profile.js';
import { coordinatorValuesFor, fillTemplate, workerValuesFor } from './fill.js';
import { ROADMAPS_README_LINES, ROADMAPS_README_V1_LINES } from './roadmaps.js';
import { SETUP_COORDINATOR_LINES, SETUP_WORKER_LINES } from './setup.js';
import type { BlockInput, BlockTemplate, SetupTexts } from './types.js';

const contextFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.context,
  version: 5,
  target: 'claudeFile',
  body: fillTemplate(CONTEXT_LINES, coordinatorValuesFor(input)),
});

const workerContextFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.workerContext,
  version: 5,
  target: 'workerFile',
  body: fillTemplate(WORKER_CONTEXT_LINES, workerValuesFor(input)),
});

/** The version of each setup block. Its text is the text of the setup file. */
export const SETUP_BLOCK_VERSION = 1;

/** The block of a setup text, or none when the text is absent or empty. The body is the text as it is. */
const setupBlock = (name: string, target: BlockTemplate['target'], text: string | null): readonly BlockTemplate[] =>
  text === null ? [] : [{ name, version: SETUP_BLOCK_VERSION, target, body: text }];

/**
 * Each node has a context block. The role block follows the layer.
 * If the recipe gives the node a worker block, put the worker context block after it.
 * The setup blocks follow the core blocks in their files.
 */
export const blockTemplatesFor = (input: BlockInput): readonly BlockTemplate[] => {
  const role = input.recipe.roles.templateFor(input);
  const workerInput = { ...input, layer: WORKER_LAYER, holderLayer: input.layer };
  const worker = input.layer >= COORDINATOR_LAYER ? input.recipe.roles.templateFor(workerInput) : null;
  const core = [role, contextFor(input), worker].filter(
    (template): template is BlockTemplate => template !== null,
  );
  const hasWorkerFile = core.some((template) => template.target === 'workerFile');
  return [
    ...core,
    ...(hasWorkerFile ? [workerContextFor(workerInput)] : []),
    ...setupBlock(blockNames.setup, 'claudeFile', input.setup.coordinator),
    ...(hasWorkerFile ? setupBlock(blockNames.setupWorker, 'workerFile', input.setup.worker) : []),
  ];
};

/** The worker block and the worker context block of the node. The worker setup block follows when its text is present. */
export const workerFileTemplatesFor = (config: FactoryConfig, setupWorker: string | null): readonly BlockTemplate[] =>
  blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: setupWorker })).filter((template) => template.target === 'workerFile');

/** What the blocks of a node depend on: its config and the setup texts. */
export const blockInputOf = (config: FactoryConfig, setup: SetupTexts): BlockInput => ({
  recipe: config.entry,
  layer: config.core.node.layer,
  nodeId: config.core.node.id,
  setup,
});

/**
 * The role blocks that another layer would hold, each as the old name of the role block of this layer.
 * A node whose layer was changed by hand holds one of them. A layer with no role template renames nothing.
 */
export const roleBlockRenames = (recipe: RecipeEntry, layer: number): readonly BlockRename[] => {
  const name = recipe.roles.nameForLayer(layer);
  if (name === null) return [];
  return recipe.roles.homeBlockNames.filter((other) => other !== name).map((from) => ({ from, to: name }));
};

export const fileTemplates = {
  profileReadme: fillTemplate(PROFILE_README_LINES),
  profileIndex: fillTemplate(PROFILE_INDEX_LINES),
  roadmapsReadme: fillTemplate(ROADMAPS_README_LINES),
  setupCoordinator: fillTemplate(SETUP_COORDINATOR_LINES),
  setupWorker: fillTemplate(SETUP_WORKER_LINES),
} as const;

export interface TemplateFile {
  readonly name: string;
  /** Path inside the state folder. */
  readonly path: string;
  readonly version: number;
  readonly text: string;
  /** Texts of versions 1 through version - 1, in order. */
  readonly bases: readonly string[];
  readonly oldHashes: readonly string[];
}

export const templateFiles: readonly TemplateFile[] = [
  {
    name: templateFileNames.profileFormat,
    path: stateRel.profileReadme,
    version: 3,
    text: `${fileTemplates.profileReadme}\n`,
    bases: [PROFILE_README_V1_LINES, PROFILE_README_V2_LINES].map((lines) => `${fillTemplate(lines)}\n`),
    oldHashes: [
      '0c8150eb1425efa114059422e6fb87e5d4d4cd7e338a8fa7031d5785a81dd976',
      '74238854d7f199cd1643a22c0492c0e06e0c93513b102871d33a1c36e81f0422',
      '2aee9f106ddc163374ce697e7dea6130a03f7051609945a7f822715862148577',
    ],
  },
  {
    name: templateFileNames.roadmapsReadme,
    path: stateRel.roadmapsReadme,
    version: 2,
    text: fileTemplates.roadmapsReadme,
    bases: [fillTemplate(ROADMAPS_README_V1_LINES)],
    oldHashes: [
      '2f9168abccda69f6ed71c8c1339ee899ad39e20c606838c750bae4d5346fad2c',
      '7bf9ee0545ef934565d5b71f91505328d1d904ddc242d8b3280d257c78b18ce5',
    ],
  },
];
