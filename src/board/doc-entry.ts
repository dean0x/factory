import { usageError, type CliResult } from '../cli/errors.js';
import { plainHostPattern } from '../core/clone-url.js';
import { ok } from '../core/result.js';
import { allOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { boardTextLimits, commandLines } from '../names.js';
import { checkFileTokens } from '../safety/secrets.js';
import { checkDocPath } from './edit.js';

export type DocEntry = { readonly kind: 'factory-path' | 'web'; readonly text: string };

const HTTPS = 'https://';
const URL_FORM = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WEB_CHAR_FAULT = /[^\x21-\x7e]|\\/;
const COMMIT_PART = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

const webEntryOf = (text: string): CliResult<DocEntry> => {
  if (!text.startsWith(HTTPS)) return usageError('the web address must start with https://');
  const cap = boardTextLimits.maxDocWebChars;
  if (text.length > cap) return usageError(`the web address has more than ${cap} characters`);
  if (WEB_CHAR_FAULT.test(text)) return usageError('the web address must use visible ASCII and no backslash');
  const host = text.slice(HTTPS.length).split(/[/?#]/, 1)[0] ?? '';
  if (host.includes('@')) return usageError('the web address must not include a user name or password');
  if (!plainHostPattern.test(host)) return usageError('the web address must have a plain host name');
  return ok({ kind: 'web', text });
};

/** Read the typed entry without opening a page or a file. Requests use the factory path rule directly. */
export const docEntryOf = (text: string, guards: GuardValues = allOn): CliResult<DocEntry> => {
  if (URL_FORM.test(text) || /^(?:https?|file):/i.test(text)) return webEntryOf(text);
  const path = checkDocPath(text, commandLines.itemDoc, guards);
  return path.ok ? ok({ kind: 'factory-path', text }) : path;
};

/** Only a complete path part can be a commit id. Keep the host, query and fragment in the check. */
export const checkWebDocTokens = (text: string, guards: GuardValues): CliResult<void> => {
  const tailAt = text.search(/[?#]/);
  const main = tailAt < 0 ? text : text.slice(0, tailAt);
  const parts = main.slice(HTTPS.length).split('/');
  const host = parts.shift() ?? '';
  const path = parts.filter((part) => !COMMIT_PART.test(part)).map((part) => `/${part}`).join('');
  const tail = tailAt < 0 ? '' : text.slice(tailAt);
  return checkFileTokens(`${HTTPS}${host}${path}${tail}`, guards, 'Remove the token from the web address.', 'the web address looks like a token');
};
