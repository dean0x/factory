import { keys, values } from '../../names.js';
import type { RecipeEntry } from '../entry.js';
import { softwareRequestPoints } from './request-points.js';
import { softwareBoard } from './board.js';
import { checkCommandFor } from './check.js';
import { softwareRecipeSchema } from './config.js';
import { prCommandFor } from './pr-command.js';
import { softwareRecordCheck } from './record.js';
import { softwareRoles } from './recipe.js';
import {
  mergeMethods,
  softwareGlossary,
  softwareProjectKeys,
  softwareWordList,
} from './words.js';

/** The software recipe: its block parser, its request points, its words, its roles, its board, its record check and its commands. */
export const softwareRecipe: RecipeEntry = {
  id: values.recipes[0],
  schema: softwareRecipeSchema,
  requestPoints: softwareRequestPoints,
  words: softwareWordList,
  glossary: softwareGlossary,
  projectKeys: [softwareProjectKeys.mergeMethod],
  projectDefaults: { [softwareProjectKeys.mergeMethod]: mergeMethods[0] },
  initProjectKeys: [keys.project.url, keys.project.repo, keys.project.defaultBranch, keys.project.gate],
  roles: softwareRoles,
  board: softwareBoard,
  recordCheck: softwareRecordCheck,
  commands: (host) => [prCommandFor(host), checkCommandFor(host)],
};
