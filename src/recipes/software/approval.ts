/**
 * The approval points of the software recipe: the id of each point.
 * The recipe owns these names. The core folders `src/core` and `src/config` never import this file: they get the points
 * from the recipe entry in `src/recipes/index.ts`.
 */

export const softwareApprovalPoints = [
  { id: 'merge' },
  { id: 'release' },
] as const;
