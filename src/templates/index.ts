import { COORDINATOR_LAYER, WORKER_LAYER, type FactoryConfig } from '../config/schema.js';
import type { GuardValues } from '../guards/types.js';
import type { BlockRename } from '../migrate/files.js';
import { blockNames, templateFileNames } from '../names.js';
import { stateRel } from '../state/layout.js';
import { approvalLines, ownerModes, type ApprovalModes, type RecipeEntry } from '../recipes/index.js';
import { CONTEXT_PARTS, WORKER_CONTEXT_PARTS } from './context.js';
import { PROFILE_INDEX_LINES, PROFILE_README_LINES } from './decision-profile.js';
import { coordinatorValuesFor, fillTemplate, linesFor, workerValuesFor } from './fill.js';
import { ROADMAPS_README_LINES, ROADMAPS_README_V1 } from './roadmaps.js';
import { safetyLines } from './safety.js';
import { SETUP_COORDINATOR_LINES, SETUP_WORKER_LINES } from './setup.js';
import type { BlockInput, BlockTemplate, SetupTexts } from './types.js';
import { WORK_RULES_PARTS } from './work-rules.js';

/**
 * The safety block belongs to the core. Every role gets it. Its approval point lines follow the modes, the recipe adds
 * its own lines, and it holds the owner prefix. It lives in the coordinator folder, so its paths are written from that folder.
 */
const safetyFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.safety,
  version: 3,
  target: 'claudeFile',
  body: fillTemplate(
    safetyLines(approvalLines(input.recipe.approvalPoints, input.modes, input.guards), input.recipe.safetyLines, input.guards),
    coordinatorValuesFor(input),
  ),
});

/** The work rules block belongs to the core, and only the node on layer 1 gets it. It lives in the coordinator folder. */
const workRulesFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.workRules,
  version: 1,
  target: 'claudeFile',
  body: fillTemplate(linesFor(WORK_RULES_PARTS, input.guards), coordinatorValuesFor(input)),
});

const contextFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.context,
  version: 1,
  target: 'claudeFile',
  body: fillTemplate(linesFor(CONTEXT_PARTS, input.guards), coordinatorValuesFor(input)),
});

const workerContextFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.workerContext,
  version: 1,
  target: 'workerFile',
  body: fillTemplate(linesFor(WORKER_CONTEXT_PARTS, input.guards), workerValuesFor(input)),
});

const NO_SETUP: SetupTexts = { coordinator: null, worker: null };

/**
 * The safety block as this package renders it for the config, effective modes and guard values. The setup texts do not change it,
 * so a caller that checks the safety block alone needs none.
 */
export const safetyTemplateFor = (
  config: FactoryConfig,
  modes: ApprovalModes,
  guards: GuardValues,
): BlockTemplate => safetyFor(blockInputOf(config, NO_SETUP, modes, guards));

/** The block of a setup text, or none when the text is absent or empty. The body is the text as it is. */
const setupBlock = (name: string, target: BlockTemplate['target'], text: string | null): readonly BlockTemplate[] =>
  text === null ? [] : [{ name, version: 1, target, body: text }];

/**
 * Each node has safety and context blocks. The role block follows the layer, and only layer 1 has work rules.
 * If the recipe gives the node a worker block, put the worker context block after it.
 * The setup blocks follow the core blocks in their files.
 */
export const blockTemplatesFor = (input: BlockInput): readonly BlockTemplate[] => {
  const role = input.recipe.roles.templateFor(input);
  const workRules = input.layer === COORDINATOR_LAYER ? workRulesFor(input) : null;
  const workerInput = { ...input, layer: WORKER_LAYER, holderLayer: input.layer };
  const worker = input.layer >= COORDINATOR_LAYER ? input.recipe.roles.templateFor(workerInput) : null;
  const core = [role, safetyFor(input), workRules, contextFor(input), worker].filter(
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

/**
 * Render the worker rules and context rules for the node. Add the worker setup block when its text is present.
 * The worker file does not use approval modes, so use the owner modes.
 */
export const workerFileTemplatesFor = (
  config: FactoryConfig,
  setupWorker: string | null,
  guards: GuardValues,
): readonly BlockTemplate[] =>
  blockTemplatesFor(
    blockInputOf(config, { coordinator: null, worker: setupWorker }, ownerModes(config.entry.approvalPoints), guards),
  ).filter((template) => template.target === 'workerFile');

/**
 * What the blocks of a node depend on: its config, setup texts, effective approval modes and effective guard values.
 * The text names the proof of a point only when its effective mode is `delegated`.
 */
export const blockInputOf = (
  config: FactoryConfig,
  setup: SetupTexts,
  modes: ApprovalModes,
  guards: GuardValues,
): BlockInput => ({
  recipe: config.entry,
  layer: config.core.node.layer,
  nodeId: config.core.node.id,
  modes,
  guards,
  ownerPrefix: config.core.owner.prefix,
  limits: {
    contextPreparePct: config.core.limits.context_prepare_pct,
    contextMaxPct: config.core.limits.context_max_pct,
  },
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
    version: 1,
    text: `${fileTemplates.profileReadme}\n`,
    bases: [],
    oldHashes: [
      '0c8150eb1425efa114059422e6fb87e5d4d4cd7e338a8fa7031d5785a81dd976',
      '74238854d7f199cd1643a22c0492c0e06e0c93513b102871d33a1c36e81f0422',
    ],
  },
  {
    name: templateFileNames.roadmapsReadme,
    path: stateRel.roadmapsReadme,
    version: 2,
    text: fileTemplates.roadmapsReadme,
    bases: [ROADMAPS_README_V1],
    oldHashes: [
      '2f9168abccda69f6ed71c8c1339ee899ad39e20c606838c750bae4d5346fad2c',
      '7bf9ee0545ef934565d5b71f91505328d1d904ddc242d8b3280d257c78b18ce5',
    ],
  },
];
