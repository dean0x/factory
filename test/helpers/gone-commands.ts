/** Removed commands and flags do not appear in current help, agent text, docs, or plugin text. */
export const GONE_COMMAND = /\bfactory (?:packet|queue|report|worker relay)\b|\b(?:worker (?:watch|reset)|self reset)\b|--force\b/;
