import { files, keys, program } from '../names.js';

/** The warning for a project with no URL: the factory works on this machine only. It names the project and the fix. */
export const unsharedWarning = (id: string): string =>
  `The ${program} cannot be shared with the repo of the project ${id}, because the project has no URL to share. ` +
  `Add an origin to the repo and set ${keys.project.url} for the project in ${files.config}.`;

/**
 * The warning for a work tree that init cloned into the root. The old folder stays as it is, and it keeps the work that
 * is not pushed. `fromOrigin` is true when the clone started from the origin of the old folder.
 */
export const oldFolderWarning = (folder: string, fromOrigin: boolean): string =>
  `The old folder ${folder} keeps the work that is not pushed. ` +
  (fromOrigin
    ? 'The clone holds only what the origin holds.'
    : 'The clone holds only the commits of the old folder, and the work that is not committed stays there.');
