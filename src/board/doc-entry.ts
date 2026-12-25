import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import { isPlainPath } from '../core/git.js';
import { projectFolderKey } from '../core/project-path.js';
import { plainHostPattern } from '../core/clone-url.js';
import { ok } from '../core/result.js';
import { allOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { boardTextLimits, commandLines, docFolderLimits, files } from '../names.js';
import { visibleLineIssue } from './text.js';
import { DOC_FOLDER_LINK_REMEDY } from './doc-folders.js';
import { checkFileTokens } from '../safety/secrets.js';
import { checkDocPath } from './edit.js';

export type DocEntry =
  | { readonly kind: 'factory-path'; readonly text: string }
  | { readonly kind: 'web'; readonly text: string }
  | { readonly kind: 'folder'; readonly text: string; readonly name: string; readonly path: string };

const HTTPS = 'https://';
const URL_MARK = '://';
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

export const folderNameOf = (text: string): string | undefined => {
  const colon = text.indexOf(':');
  if (colon < 1 || text.includes(URL_MARK)) return undefined;
  const name = text.slice(0, colon);
  return docFolderLimits.name.test(name) && !docFolderLimits.reserved.some((word) => word === name) ? name : undefined;
};

const folderEntryOf = (text: string, name: string): CliResult<DocEntry> => {
  const path = text.slice(name.length + 1);
  if (visibleLineIssue(path) !== null || path.length > boardTextLimits.maxDocPathChars || path.includes('\\')) {
    return usageError(`the doc folder path must use one visible line of at most ${boardTextLimits.maxDocPathChars} characters and no backslash`);
  }
  const config = projectFolderKey(files.localConfig);
  if (path.split('/').some((part) => part.startsWith('.') || projectFolderKey(part) === config)) {
    return safetyRefusal('the doc folder path has a refused part', DOC_FOLDER_LINK_REMEDY);
  }
  return isPlainPath(path) ? ok({ kind: 'folder', text, name, path }) : usageError('the doc folder path must be a plain relative path');
};

/** Read the typed entry without opening a page or a file. Requests use the factory path rule directly. */
export const docEntryOf = (text: string, guards: GuardValues = allOn): CliResult<DocEntry> => {
  if (text.includes(URL_MARK) || /^(?:https?|file):/i.test(text)) return webEntryOf(text);
  const name = folderNameOf(text);
  if (name !== undefined) return folderEntryOf(text, name);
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
