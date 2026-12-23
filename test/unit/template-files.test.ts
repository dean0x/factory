import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { BLOCK_NAME_PATTERN } from '../../src/state/schema.js';
import * as templates from '../../src/templates/index.js';
import { allBlocks } from '../helpers/blocks.js';

const pins = {
  'profile-format': ['2aee9f106ddc163374ce697e7dea6130a03f7051609945a7f822715862148577'],
  'roadmaps-readme': ['7bf9ee0545ef934565d5b71f91505328d1d904ddc242d8b3280d257c78b18ce5'],
};

it('uses separate record names for template files and blocks', () => {
  expect(templates.templateFiles).toMatchObject([
    { name: 'profile-format', path: 'decision-profile/README-format.md' },
    { name: 'roadmaps-readme', path: 'roadmaps/README.md' },
  ]);
  for (const { name } of templates.templateFiles) {
    expect(name).toMatch(BLOCK_NAME_PATTERN);
    expect(allBlocks.map((block) => block.name)).not.toContain(name);
  }
});

it.each(Object.entries(pins))('keeps the released text of %s at each version', (name, expected) => {
  const file = templates.templateFiles?.find((entry) => entry.name === name);
  if (file === undefined) throw new Error(`No release list for ${name}`);
  const remedy = 'Move the old text to bases. Raise the version. Add a pin. Never change an old pin.';
  expect(file.bases, remedy).toHaveLength(file.version - 1);
  expect([...file.bases, file.text].map((text) => createHash('sha256').update(text).digest('hex')), remedy).toEqual(expected);
});
