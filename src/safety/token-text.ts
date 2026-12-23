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

/** A long run that mixes lower case, upper case and digits looks like random data. */
const isRandomLooking = (run: string): boolean => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

/** True when the text holds a known token prefix or a hex run of 40 characters or more. */
export const hasKnownTokenShape = (text: string): boolean =>
  TOKEN_PREFIXES.some((pattern) => pattern.test(text)) || HEX_RUN.test(text) || keyStart.test(text);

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
  const slashes = run.split('/').length - 1;
  return slashes > 0 && !run.includes('+') && (/[-_]/.test(run) || (run.startsWith('/') && slashes > 1));
};

/**
 * True when the text of a file holds a token: a known prefix, a hex run of 40 characters or more, or a long base64 run.
 * A text holds paths and URLs, and a long path with mixed letters and digits looks like random data, so a run that is a
 * path (see `isPathLike`) is not a token.
 */
export const textHasToken = (text: string): boolean =>
  hasKnownTokenShape(text) || (text.match(BASE64_RUN) ?? []).some((run) => !isPathLike(run) && isRandomLooking(run));

const privateKeyStart = '-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----';
const privateKeyEnd = '-----END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----';
const keyStart = new RegExp(privateKeyStart);
const keyBlock = new RegExp(`${privateKeyStart}[\\s\\S]*?(?:${privateKeyEnd}|$)`, 'g');
const knownRuns = new RegExp([...TOKEN_PREFIXES, HEX_RUN].map((pattern) => pattern.source).join('|'), 'g');
export const redactionMark = '[redacted]';

/** Remove recognised values, not their surrounding text. A private key is one value. */
export const redactTokens = (text: string): { readonly text: string; readonly count: number } => {
  let count = 0;
  const mark = (): string => {
    count += 1;
    return redactionMark;
  };
  const replaced = text.replace(keyBlock, mark).replace(knownRuns, mark).replace(BASE64_RUN, (run) =>
    !isPathLike(run) && isRandomLooking(run) ? mark() : run,
  );
  return textHasToken(replaced) ? { text: redactionMark, count: count + 1 } : { text: replaced, count };
};
