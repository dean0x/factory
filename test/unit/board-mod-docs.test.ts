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

it('tells desktop users that factory never collects usage', () => {
  expect(desktop).toContain('Factory never runs `tokenmeter collect`.');
});

it('uses only the example user for absolute home paths in the desktop guide', () => {
  expect(desktop).toContain('/Users/example/');
  const withoutExamples = desktop.replaceAll('/Users/example/', '');
  expect(/[\\/](?:Users|home)[\\/]|-Users-/i.test(withoutExamples)).toBe(false);
});
