import { describe, expect, it } from 'vitest';
import { docEntryOf } from '../../src/board/doc-entry.js';

describe('doc entries', () => {
  it.each(['https://Example.test/Guide%20One?view=full#part', 'http://example.test:8443/Guide', 'file:///docs/guide.md', 'HTTPS:guide'])(
    'reads %s as a web link with its exact text',
    (text) => {
      expect(docEntryOf(text)).toEqual({ kind: 'web', text });
    },
  );

  it.each([
    ['guides:docs/guide.md', 'docs/guide.md'],
    ['guides:.notes/guide.md', '.notes/guide.md'],
    ['guides:a:b.md', 'a:b.md'],
  ])('reads %s as a file of the doc folder', (text, path) => {
    expect(docEntryOf(text)).toEqual({ kind: 'folder', text, name: 'guides', path });
  });

  it.each(['docs/guide.md', '.notes/guide.md', './docs/guide.md', 'Notes:guide.md', ':guide.md'])('reads %s as a path from the factory folder', (text) => {
    expect(docEntryOf(text)).toEqual({ kind: 'factory-path', text });
  });
});
