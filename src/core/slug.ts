export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const isSlug = (text: string): boolean => SLUG_PATTERN.test(text);
