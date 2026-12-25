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
export const HIDDEN_KEY = '<key>';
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
const looksLikeToken = (text: string): boolean =>
  hasKnownTokenShape(text) || (text.match(BASE64_RUN) ?? []).some(isRandomLooking);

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

/** A key that looks like a token is replaced, so a path or an error text never repeats it. */
export const hideTokenKey = (segment: PropertyKey): string => {
  const text = String(segment);
  return looksLikeToken(text) ? HIDDEN_KEY : text;
};
