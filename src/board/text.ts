import { displayLine } from '../cli/output.js';
import { maxEchoChars } from '../names.js';
import { pathHasToken } from '../safety/secrets.js';

/** The rules for the text of a board write. A text is not empty, and a note is also one line. A view shows each text as one line. */

/** Typed text for a message: cleaned, cut and quoted. A text that looks like a token is hidden, so no message repeats it. */
export const shown = (text: string): string =>
  JSON.stringify(pathHasToken(displayLine(text, text.length)) ? '<hidden>' : displayLine(text, maxEchoChars));

/** Why a text can not be stored, as a phrase for a message ("the title ..."), or null when it can. */
export const textIssue = (text: string): string | null => (text.trim() === '' ? 'is empty' : null);

const LINE_BREAK = /[\n\r]/;

/** Why a text can not be a note, or null when it can. The space at its ends does not count, because a write removes it. */
export const noteIssue = (text: string): string | null =>
  textIssue(text) ?? (LINE_BREAK.test(text.trim()) ? 'is not one line' : null);
