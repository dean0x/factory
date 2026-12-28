import { readFileSync } from 'node:fs';

type ScreenName = 'add-folder' | 'busy' | 'numbered' | 'permission' | 'question' | 'question-small' | 'shell-mode' | 'trust' | 'trust-repository' | 'wrapped';

/** A screen of Claude Code from `test/fixtures/claude/screens`. */
export const recordedScreen = (name: ScreenName): string =>
  readFileSync(new URL(`../fixtures/claude/screens/${name}.txt`, import.meta.url), 'utf8');

/** The prompt line of Claude Code, with its colour codes, and then what stands in the input box. */
export const promptLine = (rest: string): string => `\u001b[38;5;248m❯\u00a0\u001b[39m${rest}`;

/** A screen of Claude Code with its input box at the bottom, which holds these rows. */
export const boxedScreen = (...inside: readonly string[]): string =>
  ['─'.repeat(40), ...inside, '─'.repeat(40), '  ? for shortcuts'].join('\n');

/** A screen with this text, and its colour codes, after the prompt of the input box. */
export const draftScreen = (rest: string): string => boxedScreen(promptLine(rest));
