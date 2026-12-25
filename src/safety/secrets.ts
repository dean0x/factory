import { safetyRefusal, type CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { address, guardIds, keys, nodeSendReasons } from '../names.js';

const TOKEN_PREFIXES: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{4,}/,
  /gh[po]_[A-Za-z0-9]{8,}/,
  /github_pat_[A-Za-z0-9_]{8,}/,
  /xox[abp]-[A-Za-z0-9-]{8,}/,
  /AKIA[A-Z0-9]{8,}/,
  /AIza[A-Za-z0-9_-]{35}/,
];

const HEX_RUN = /[0-9a-fA-F]{40,}/;
const BASE64_RUN = /[A-Za-z0-9+/_-]{40,}/g;
const MAX_DEPTH = 16;
const MAX_NODES = 5000;
const HIDDEN_KEY = '<key>';
const PART_RUN = /[A-Za-z0-9+_-]{40,}/g;
const MIN_RANDOM_CHARS = 16;
const MIN_CHANGE_SHARE = 0.4;

/** A long run that mixes lower case, upper case and digits looks like random data. */
const isRandomLooking = (run: string): boolean => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

/** True when the text holds a known token prefix or a hex run of 40 characters or more. */
export const hasKnownTokenShape = (text: string): boolean =>
  TOKEN_PREFIXES.some((pattern) => pattern.test(text)) || HEX_RUN.test(text);

/**
 * True when the text looks like a token: a known prefix, a hex run of 40 characters or more,
 * or a long base64 run. A long name in lower case with hyphens, or a path, is not a token.
 */
export const looksLikeToken = (text: string): boolean =>
  hasKnownTokenShape(text) || (text.match(BASE64_RUN) ?? []).some(isRandomLooking);

/**
 * A run is a path or a URL when it holds a slash and no plus sign, and it has one more sign. The first sign is a hyphen or an
 * underscore: neither base64 alphabet holds a slash together with one of them. The second sign is a leading slash with a
 * second slash, which is an absolute path. A base64 secret with a slash and no plus sign has neither sign, so it is no path.
 */
const isPathLike = (run: string): boolean => {
  const slash = run.indexOf('/');
  return slash >= 0 && !run.includes('+') && (/[-_]/.test(run) || (slash === 0 && run.includes('/', 1)));
};

/**
 * True when the text of a file holds a token: a known prefix, a hex run of 40 characters or more, or a long base64 run.
 * A text holds paths and URLs, and a long path with mixed letters and digits looks like random data, so a run that is a
 * path (see `isPathLike`) is not a token.
 */
export const textHasToken = (text: string): boolean => {
  if (hasKnownTokenShape(text)) return true;
  // Find the edges of each run. A single run can fill a whole doc file.
  const edges = /[^A-Za-z0-9+/_-]/g;
  let start = 0;
  for (const edge of text.matchAll(edges)) {
    if (edge.index - start >= 40) {
      const run = text.slice(start, edge.index);
      if (!isPathLike(run) && isRandomLooking(run)) return true;
    }
    start = edge.index + 1;
  }
  if (text.length - start < 40) return false;
  const run = text.slice(start);
  return !isPathLike(run) && isRandomLooking(run);
};

/** The class of a character: lower case, upper case, digit, or another sign. */
const classOf = (char: string): number => [/[a-z]/, /[A-Z]/, /[0-9]/].findIndex((pattern) => pattern.test(char));

/**
 * Random data changes between lower case, upper case and digits at most characters. A name of joined words changes only at
 * the start of a word or a number. Only the pieces between hyphens and underscores that mix all three classes count, so a
 * long title with hyphens is no random data.
 */
const isRandomPart = (run: string): boolean => {
  const pieces = run.split(/[-_]/).filter(isRandomLooking);
  const chars = pieces.reduce((sum, piece) => sum + piece.length, 0);
  const changes = pieces.reduce(
    (sum, piece) => sum + [...piece].filter((char, index, all) => index > 0 && classOf(char) !== classOf(all[index - 1] ?? '')).length,
    0,
  );
  return chars >= MIN_RANDOM_CHARS && changes / (chars - pieces.length) >= MIN_CHANGE_SHARE;
};

/**
 * The token rule for a path and for a web address: a known prefix, a hex run of 40 characters or more, or one part with a run
 * of 40 characters or more that is random data. Each part counts alone, so a long path of ordinary names is not a token.
 */
export const pathHasToken = (path: string): boolean =>
  hasKnownTokenShape(path) || (path.match(PART_RUN) ?? []).some(isRandomPart);

/** Check a file, a note or a close reason for tokens. The message never repeats the input text. */
export const checkFileTokens = (text: string, guards: GuardValues, hint: string, reason: string = nodeSendReasons.token): CliResult<void> =>
  isGuardOn(guards, guardIds.secrets) && textHasToken(text) ? safetyRefusal(reason, hint) : ok(undefined);

const ITEM_INDEX = /^\d+$/;

/** The key path of the address of a node link: `parent.address` or `children.<n>.address`. */
const isLinkAddressPath = (path: readonly string[]): boolean => {
  const [first, ...rest] = path;
  if (first === keys.root.parent) return rest.length === 1 && rest[0] === keys.link.address;
  return first === keys.root.children && rest.length === 2 && ITEM_INDEX.test(rest[0] ?? '') && rest[1] === keys.link.address;
};

/** The key path of a local source or doc folder: `sources.<project path>` or `doc_folders.<name>`. */
const isLocalPath = (path: readonly string[]): boolean =>
  path.length === 2 && (path[0] === keys.root.sources || path[0] === keys.root.docFolders);

/** The key path of the clone URL of a project: `recipe.projects.<n>.url`. */
const isCloneUrlPath = (path: readonly string[]): boolean => {
  const [first, second, index, last, ...rest] = path;
  return (
    first === keys.root.recipe &&
    second === keys.recipe.projects &&
    ITEM_INDEX.test(index ?? '') &&
    last === keys.project.url &&
    rest.length === 0
  );
};

/**
 * File addresses, local sources, clone URLs and doc folder paths can look like base64. The schema checks the
 * user and secret parts of sources and clone URLs. For these paths, check only known prefixes and hex runs.
 */
const looksLikeTokenAt = (path: readonly string[], text: string): boolean => {
  const isPathValue =
    (isLinkAddressPath(path) && text.startsWith(address.scheme)) || isLocalPath(path) || isCloneUrlPath(path);
  return isPathValue ? hasKnownTokenShape(text) : looksLikeToken(text);
};

/** A key that looks like a token is replaced, so a path or an error text never repeats it. */
export const hideTokenKey = (segment: PropertyKey): string => {
  const text = String(segment);
  return looksLikeToken(text) ? HIDDEN_KEY : text;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The key paths of the string values that look like tokens, for example `proxies.0.base_url`.
 * The result never holds a value. A key that looks like a token is hidden.
 */
export const findTokenPaths = (raw: unknown): readonly string[] => {
  const found: string[] = [];
  let budget = MAX_NODES;

  const visit = (value: unknown, path: readonly string[], depth: number): void => {
    if (budget <= 0 || depth > MAX_DEPTH) return;
    budget -= 1;
    if (typeof value === 'string') {
      if (looksLikeTokenAt(path, value)) found.push(path.join('.'));
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, String(index)], depth + 1));
    } else if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) {
        visit(item, [...path, hideTokenKey(key)], depth + 1);
      }
    }
  };

  visit(raw, [], 0);
  return found;
};
