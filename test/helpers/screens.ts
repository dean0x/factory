import { readFileSync } from 'node:fs';

type ScreenName = 'add-folder' | 'busy' | 'numbered' | 'permission' | 'question' | 'question-small' | 'shell-mode' | 'trust' | 'trust-repository' | 'wrapped';

/** A screen of Claude Code from `test/fixtures/claude/screens`. */
export const recordedScreen = (name: ScreenName): string =>
  readFileSync(new URL(`../fixtures/claude/screens/${name}.txt`, import.meta.url), 'utf8');
