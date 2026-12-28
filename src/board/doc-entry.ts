import { docFolderLimits } from '../names.js';

/** A doc entry: a web link, a file of a doc folder as `NAME:PATH`, or a path from the factory folder. */
export type DocEntry =
  | { readonly kind: 'web'; readonly text: string }
  | { readonly kind: 'folder'; readonly text: string; readonly name: string; readonly path: string }
  | { readonly kind: 'factory-path'; readonly text: string };

const WEB_LINK = /:\/\/|^(?:https?|file):/i;

/** Read a doc entry from its text alone. It opens no page and no file. */
export const docEntryOf = (text: string): DocEntry => {
  if (WEB_LINK.test(text)) return { kind: 'web', text };
  const colon = text.indexOf(':');
  const name = text.slice(0, Math.max(0, colon));
  return docFolderLimits.name.test(name) ? { kind: 'folder', text, name, path: text.slice(colon + 1) } : { kind: 'factory-path', text };
};
