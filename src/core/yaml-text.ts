import { LineCounter, parseDocument } from 'yaml';
import { err, ok, type Result } from './result.js';

/** Parse YAML without aliases or duplicate keys. An error never repeats source text. */
export const parseYamlText = (text: string): Result<unknown, string> => {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, lineCounter });
  const first = doc.errors[0];
  if (first !== undefined) {
    return err(`line ${lineCounter.linePos(first.pos[0]).line}: ${first.code}`);
  }
  try {
    return ok(doc.toJS({ maxAliasCount: 0 }));
  } catch {
    return err('aliases are not allowed');
  }
};
