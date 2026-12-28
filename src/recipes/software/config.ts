import { z } from 'zod';
import { branchName, slug, uniqueIds } from '../../config/primitives.js';
import { describeProjectPathIssue, projectPathIssue } from '../../core/project-path.js';
import { keys, roles, values } from '../../names.js';
import { mergeMethods, softwareProjectKeys } from './words.js';

const MAX_PROJECTS = 100;
/** The longest name of a folder that common file systems accept. */
const MAX_FOLDER_NAME_CHARS = 255;

/** The path of a project: one folder name inside the root, and not a reserved name (design 4.3). */
const projectPathSchema = z
  .string()
  .min(1)
  .max(MAX_FOLDER_NAME_CHARS)
  .superRefine((value, ctx) => {
    const issue = projectPathIssue(value);
    if (issue !== null) ctx.addIssue({ code: 'custom', message: describeProjectPathIssue(issue) });
  });

const variantSchema = z.enum(values.variants, { error: `must be one of: ${values.variants.join(', ')}` });

const projectSchema = z.strictObject({
  [keys.project.id]: slug,
  /** What git clones from: a URL of a host. A file URL or a path works on one machine only. */
  [keys.project.url]: z.string().min(1).optional(),
  [keys.project.repo]: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/, `must look like ${roles.owner}/name`)
    .optional(),
  [keys.project.path]: projectPathSchema,
  [keys.project.defaultBranch]: branchName,
  [softwareProjectKeys.mergeMethod]: z.enum(mergeMethods, { error: `must be one of: ${mergeMethods.join(', ')}` }),
  [keys.project.variant]: variantSchema.optional(),
  [keys.project.gate]: z.strictObject({ [keys.gate.checks]: z.array(z.string().min(1).max(500)).max(50) }),
  [keys.project.heavyTest]: z.string().min(1).max(500).optional(),
});

/** The `recipe` block of the software recipe. The core gives the whole block to this parser. */
export const softwareRecipeSchema = z
  .strictObject({
    [keys.recipe.id]: z.literal(values.recipes[0]),
    [keys.recipe.variant]: variantSchema,
    [keys.recipe.projects]: z.array(projectSchema).max(MAX_PROJECTS),
  })
  .superRefine((recipe, ctx) => {
    uniqueIds(ctx, [keys.recipe.projects], keys.project.id, recipe.projects);
  });
