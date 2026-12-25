import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('approval check: static checks of the source', () => {
  it.each(['board/decide.ts', 'board/local.ts', 'board/record-flow.ts', 'commands/item.ts'])('%s has no command import outside its layer', (path) => {
    const file = join(__dirname, '..', '..', 'src', path);
    const source = readFileSync(file, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const imported = [...code.matchAll(/\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g)]
      .map((match) => resolve(dirname(file), match[1] ?? ''));
    const forbidden = path === 'board/record-flow.ts'
      ? /[/\\]commands[/\\]/
      : /[/\\](?:decide-read|commands[/\\]decide)(?:\.[cm]?[jt]s)?$/;
    expect(imported.filter((name) => forbidden.test(name))).toEqual([]);
  });
});
