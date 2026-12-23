import { safetyRefusal, type CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { address, guardIds, keys, nodeSendReasons } from '../names.js';
import { hasKnownTokenShape, looksLikeToken, textHasToken } from './token-text.js';

export { looksLikeToken, redactTokens, textHasToken } from './token-text.js';

const MAX_DEPTH = 16;
const MAX_NODES = 5000;
const HIDDEN_KEY = '<key>';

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

/** The key path of the local source of a project: `sources.<project path>`. */
const isSourcePath = (path: readonly string[]): boolean => path.length === 2 && path[0] === keys.root.sources;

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
 * A file address of a node link, the local source of a project and the clone URL of a project are long paths, and a
 * path holds `/` like base64 does. The schema checks the user and the secret part of the last two. So these values get
 * the tests of the known prefix and of the hex run only. Any other value gets all the tests.
 */
const looksLikeTokenAt = (path: readonly string[], text: string): boolean => {
  const isPathValue =
    (isLinkAddressPath(path) && text.startsWith(address.scheme)) || isSourcePath(path) || isCloneUrlPath(path);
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
