import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const MOD = join(__dirname, '../../plugins/factory-board');
const desktop = readFileSync(join(MOD, 'DESKTOP.md'), 'utf8');

it('lists exactly the plugin option keys in the desktop guide', () => {
  const manifest = JSON.parse(readFileSync(join(MOD, '.claude-plugin/plugin.json'), 'utf8')) as {
    readonly userConfig: Readonly<Record<string, unknown>>;
  };
  const options = [...desktop.matchAll(/^\| `([A-Za-z][A-Za-z0-9]*)` \|/gm)].map(([, option]) => option);
  expect(options.sort()).toEqual(Object.keys(manifest.userConfig).sort());
});

it.each([
  ['the factory README', join(MOD, '../../README.md')],
  ['the Pulse README', join(MOD, 'README.md')],
  ['the desktop guide', join(MOD, 'DESKTOP.md')],
])('explains how Pulse updates usage in %s', (_label, path) => {
  const text = readFileSync(path, 'utf8');
  expect(text).toMatch(/tokenmeter.*0\.11\.0 or newer/i);
  expect(text).toContain("Factory sends this home's task source after each change to the open set, a stage or an assignment.");
  expect(text).toContain('Other sync clients keep their data.');
  expect(text).toContain('The mod runs collect at most once in 5 minutes.');
  expect(text).toContain('The values fill by themselves, with no schedule to set.');
});

it('uses no absolute home paths in the desktop guide', () => {
  expect(/[\\/](?:Users|home)[\\/]|-Users-/i.test(desktop)).toBe(false);
});
