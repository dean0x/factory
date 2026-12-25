import { describe, expect, it } from 'vitest';
import { checkStoredDoc, docEntryOf } from '../../src/board/edit.js';
import { commandLines } from '../../src/names.js';

const address = 'https://Example.test/Guide%20One?view=full#part';

describe('doc entries', () => {
  it('keeps the typed web address and separates it from a factory path', () => {
    expect(docEntryOf(address, commandLines.itemDoc)).toEqual({ ok: true, value: { kind: 'web', text: address } });
    expect(docEntryOf('docs/guide.md', commandLines.itemDoc)).toEqual({ ok: true, value: { kind: 'factory-path', text: 'docs/guide.md' } });
  });

  it.each([
    ['http://Example.test/Guide', 'must start with https://'],
    ['https://user@Example.test/Guide', 'must not include a user name or password'],
    ['https://@Example.test/Guide', 'must not include a user name or password'],
    ['https://Example.test\\Guide', 'must use visible ASCII and no backslash'],
    ['https://Example.test/Gu\tide', 'must use visible ASCII and no backslash'],
    ['https://Éxample.test/Guide', 'must use visible ASCII and no backslash'],
    ['https://example.test:8443/Guide', 'must have a plain host name'],
    ['https:///Guide', 'must have a plain host name'],
    [address.padEnd(301, 'x'), 'has more than 300 characters'],
  ])('refuses a web address that breaks the form rule', (text, reason) => {
    expect(docEntryOf(text, commandLines.itemDoc)).toEqual({ ok: false, error: { kind: 'usage', message: `the web address ${reason}` } });
  });

  it.each(['.notes/guide.md', 'docs/.guide.md'])('takes the path %s for an item and not for a request', (text) => {
    const refused = { ok: false, error: { kind: 'usage', message: expect.stringContaining('has a part that starts with a dot') } };
    expect(docEntryOf(text, commandLines.itemDoc)).toEqual({ ok: true, value: { kind: 'factory-path', text } });
    expect(docEntryOf(text, commandLines.requestDoc)).toMatchObject(refused);
    expect(checkStoredDoc(text, commandLines.requestAdd)).toMatchObject(refused);
  });

  it.each([commandLines.itemDoc, commandLines.requestDoc])('refuses a dot part and the local config below a doc folder for %s', (command) => {
    for (const text of ['guides:.notes/guide.md', 'guides:docs/FACTORY.LOCAL.YAML']) {
      expect(docEntryOf(text, command)).toMatchObject({ ok: false, error: { kind: 'safety', message: 'the doc folder path has a refused part' } });
    }
  });
});
