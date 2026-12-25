/**
 * The ids of the guards of the software recipe, and the config file that its rows cite. They live here, apart from the
 * rows, so that every file of the rows can use them.
 */

export const softwareGuardIds = {
  adminMerge: 'admin-merge',
  approvalMerge: 'approval-merge',
  approvalRelease: 'approval-release',
  mergeQuality: 'merge-quality',
  prRules: 'pr-rules',
} as const;

export const CONFIG_FILE = 'src/recipes/software/config.ts';
