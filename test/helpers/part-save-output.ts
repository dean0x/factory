import { expect } from 'vitest';

const partHint = 'Do not commit yet. Make the files fit together with all the old text or all the new text. Keep each of your edits. In .factory, use "git status", "git diff" and "git diff --cached" to check the files.';

export const expectPartSaveOutput = (output: string): void => {
  expect(output.split(partHint), output).toHaveLength(2);
  const rest = output.replace(partHint, '');
  expect(rest).not.toMatch(/\b(?:commit (?:yet|only|or|the|your|these|it)|(?:git|to|you|should|must|can) commit)\b|(?:^|[.!?]\s+|\n\s*)commit\b/i);
  expect(rest).not.toMatch(/\b(?:run\b[^\n]*\bagain|re-?run|retry)\b/i);
};
