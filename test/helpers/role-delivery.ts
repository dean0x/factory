import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import type { FakeDeps } from './fake-deps.js';

/** The path of the owner setup text of a worker, from the factory folder. */
export const SETUP_WORKER = 'setup/roles/worker.md';

/** The variables that name the state folder of the user, which holds the factory list. */
export const STATE_ENV = { XDG_STATE_HOME: '/state' } as const;

/** The text of the settings file that the program writes into a work copy: every own hook entry, and no other key. */
export const OWN_SETTINGS_TEXT = `${JSON.stringify(ownSettingsEntries, null, 2)}\n`;

/** The settings file of a work copy. */
export const settingsFileOf = (workCopy: string): string => `${workCopy}/.claude/settings.local.json`;

/** The work copy holds the own hook entries, so a launch finds the hook that gives the role text. */
export const seedOwnHooks = (deps: FakeDeps, workCopy: string): void => deps.seed(settingsFileOf(workCopy), OWN_SETTINGS_TEXT);

/** The owner wrote this setup text for the worker. With no setup file, the role text is the package rules alone. */
export const seedSetupText = (deps: FakeDeps, home: string, text: string): void => deps.seed(`${home}/${SETUP_WORKER}`, text);

/** The owner wrote a setup text for the worker that the program can not use: this text, and a line that starts a block. */
export const seedFaultySetup = (deps: FakeDeps, home: string, text = 'Write tests first.'): void =>
  deps.seed(`${home}/${SETUP_WORKER}`, `${text}\n<!-- factory:begin rules v1 -->\n`);

/** The message of the error for the setup text of `seedFaultySetup`. */
export const FAULTY_SETUP_MESSAGE = 'setup/roles/worker.md holds a line that starts a managed block';
