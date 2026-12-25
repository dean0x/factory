import { prefixPlaceholders } from '../names.js';

interface PrefixValues {
  readonly owner: string;
  readonly node: string;
  readonly date: string;
}

/** Fill the slots once. Text in a value stays literal. */
export const fillOwnerPrefix = (template: string, { owner, node, date }: PrefixValues): string =>
  template.replace(/\{owner\}|\{node\}|\{date\}/g, (slot) => {
    if (slot === prefixPlaceholders.owner) return owner;
    if (slot === prefixPlaceholders.node) return node;
    return date;
  });

/** The literal parts of the template, with the owner filled in. Only the node and date slots vary. */
const literalParts = (prefix: string, display: string): readonly string[] =>
  prefix
    .split(prefixPlaceholders.node)
    .flatMap((part) => part.split(prefixPlaceholders.date))
    .map((part) => part.replaceAll(prefixPlaceholders.owner, () => display));

/** True when the text holds all parts in this order, with the exact letter case. */
const holdsInOrder = (text: string, parts: readonly string[]): boolean => {
  let offset = 0;
  for (const part of parts) {
    const found = text.indexOf(part, offset);
    if (found === -1) return false;
    offset = found + part.length;
  }
  return true;
};

/** The exact check that accepts an owner line. */
export const hasOwnerPrefix = (decision: string, prefix: string, display: string): boolean =>
  holdsInOrder(decision, literalParts(prefix, display));

/**
 * Refuse the owner prefix in new text even when the white space differs. Do not use this to accept a relay.
 * The parts have no space at their ends, so this check finds each line that the exact check finds, also with an empty slot.
 */
export const hasOwnerPrefixInText = (text: string, prefix: string, display: string): boolean => {
  const oneSpace = (value: string): string => value.replace(/\s+/gu, ' ');
  return holdsInOrder(oneSpace(text), literalParts(prefix, display).map((part) => oneSpace(part).trim()));
};
