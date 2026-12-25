import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import { isPlainPath } from '../core/git.js';
import { projectFolderKey } from '../core/project-path.js';
import { plainHostPattern } from '../core/clone-url.js';
import { maxPathParts } from '../core/root-paths.js';
import { ok } from '../core/result.js';
import { boardTextLimits, docFolderLimits, files } from '../names.js';
import { visibleLineIssue } from './text.js';
import { docFolderLinkRemedy, type DocCommand } from './doc-folders.js';

/** A doc entry that is no path of the factory folder. */
export type LinkEntry =
  | { readonly kind: 'web'; readonly text: string }
  | { readonly kind: 'folder'; readonly text: string; readonly name: string; readonly path: string };

export type DocEntry = { readonly kind: 'factory-path'; readonly text: string } | LinkEntry;

const HTTPS = 'https://';
const URL_MARK = '://';
const WEB_CHAR_FAULT = /[^\x21-\x7e]|\\/;

const webEntryOf = (text: string): CliResult<LinkEntry> => {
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

const folderEntryOf = (text: string, name: string, command: DocCommand): CliResult<LinkEntry> => {
  const path = text.slice(name.length + 1);
  if (visibleLineIssue(path) !== null || path.length > boardTextLimits.maxDocPathChars || path.includes('\\')) {
    return usageError(`the doc folder path must use one visible line of at most ${boardTextLimits.maxDocPathChars} characters and no backslash`);
  }
  const parts = path.split('/');
  if (parts.length > maxPathParts) return usageError(`the doc folder path has more than ${maxPathParts} parts`);
  const config = projectFolderKey(files.localConfig);
  if (parts.some((part) => part.startsWith('.') || projectFolderKey(part) === config)) {
    return safetyRefusal('the doc folder path has a refused part', docFolderLinkRemedy(command));
  }
  return isPlainPath(path) ? ok({ kind: 'folder', text, name, path }) : usageError('the doc folder path must be a plain relative path');
};

/** Read a typed web link or folder link without opening a page or a file. The value is null for a text that is neither. */
export const linkEntryOf = (text: string, command: DocCommand): CliResult<LinkEntry> | null => {
  if (text.includes(URL_MARK) || /^(?:https?|file):/i.test(text)) return webEntryOf(text);
  const name = folderNameOf(text);
  return name === undefined ? null : folderEntryOf(text, name, command);
};

/** The most characters of a doc entry of this form. A folder link has its name and a colon before the path. */
export const docTextCap = (text: string): number => {
  if (text.startsWith(HTTPS)) return boardTextLimits.maxDocWebChars;
  const name = folderNameOf(text);
  return boardTextLimits.maxDocPathChars + (name === undefined ? 0 : name.length + 1);
};
