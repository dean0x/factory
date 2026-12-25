import { z } from 'zod';
import { guardOf } from '../../src/guards/build.js';
import { slug } from '../../src/config/primitives.js';
import type { ApprovalPoint, RecipeBoard, RecipeEntry, RecipeRegistry, RecipeRoles } from '../../src/recipes/entry.js';
import { blockNames, keys, layers, values } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { coordinatorValuesFor, fillTemplate } from '../../src/templates/fill.js';
import type { BlockInput, BlockTemplate } from '../../src/templates/types.js';

/**
 * A recipe for a publishing house. It has no word of the software recipe. A test passes it in a registry to prove that the
 * core runs a recipe that it does not know: two approval points, one role text, and a project that has an id and a path.
 */
export const publishApprovalPoints: readonly ApprovalPoint[] = [
  {
    id: 'publish',
    label: 'publish a book',
    guard: 'book-approval',
  },
  {
    id: 'send',
    label: 'send a letter to readers',
    guard: 'letter-approval',
  },
];

export const publishRecipeId = 'publishing';

const variantSchema = z.enum(values.variants);

const publishSchema = z.strictObject({
  [keys.recipe.id]: z.literal(publishRecipeId),
  [keys.recipe.variant]: variantSchema,
  [keys.recipe.projects]: z.array(z.strictObject({ [keys.project.id]: slug, [keys.project.path]: z.string().min(1).max(255) })).max(20),
});

const COORDINATOR_LINES: readonly string[] = [
  '# Coordinator of a publishing house',
  '',
  'You run the {{program}} for the {{owner}} of a publishing house. You give assignments to {{worker}}s.',
];

const coordinatorFor = (input: BlockInput): BlockTemplate => ({
  name: blockNames.coordinator,
  version: 1,
  target: 'claudeFile',
  body: fillTemplate(COORDINATOR_LINES, coordinatorValuesFor(input)),
});

const publishRoles: RecipeRoles = {
  nameForLayer: (layer) => (layer === layers.coordinator ? blockNames.coordinator : null),
  templateFor: (input) => (input.layer === layers.coordinator ? coordinatorFor(input) : null),
  homeBlockNames: [blockNames.coordinator],
};

/**
 * The board data of the publishing recipe. It has its own queue key, its own stages and a flow name that differs from the
 * flow names of the software recipe, so a test can prove that the core prints the flow name of the recipe.
 */
export const publishBoard: RecipeBoard = {
  queueKey: 'proofs',
  stages: ['draft', 'proof', 'approved', 'printed'],
  flowOnly: { printed: 'press flow' },
};

export const publishRecipe: RecipeEntry = {
  id: publishRecipeId,
  schema: publishSchema,
  approvalPoints: publishApprovalPoints,
  words: ['publish', 'send'],
  glossary: [{ term: 'book', text: 'In the publishing {{recipe}}, a project is one book. Its folder holds the pages of the book.' }],
  projectKeys: [],
  projectDefaults: {},
  initProjectKeys: [],
  roles: publishRoles,
  board: publishBoard,
  guards: publishApprovalPoints.map((point) => guardOf(point.guard, point.label, point.label)),
  guardRows: [],
};

/** The registry of a package that holds the publishing recipe only. */
export const publishRegistry: RecipeRegistry = [publishRecipe];

/** The registry of a package that holds the software recipe, which is the default, and the publishing recipe. */
export const twoRecipeRegistry: RecipeRegistry = [...recipes, publishRecipe];
