/**
 * The approval points of the software recipe: the id, the label and the guard of each point.
 * The recipe owns these names. The core folders `src/core` and `src/config` never import this file: they get the points
 * from the recipe entry in `src/recipes/index.ts`.
 */

import { softwareGuardIds } from './guard-parts.js';

export const softwareApprovalPoints = [
  {
    id: 'merge',
    label: 'merge a pull request',
    guard: softwareGuardIds.approvalMerge,
  },
  {
    id: 'release',
    label: 'release a version',
    guard: softwareGuardIds.approvalRelease,
  },
] as const;
