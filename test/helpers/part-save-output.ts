import { expect } from 'vitest';

const partHint = 'Do not commit yet. Make the files fit together with all the old text or all the new text. Keep each of your edits. In .factory, use "git status", "git diff" and "git diff --cached" to check the files.';

const path = String.raw`[\w./-]+`;
const item = String.raw`(?:index: )?${path}(?: -> ${path})?`;
const kept = String.raw`${item} \((?:changed; your edit stays|keeps the new state|not written|staged entry stays; use git diff --cached)\)`;
const show = String.raw`git show [0-9a-f]{40}:${path}`;

/** Each other text that an error can hold after only a part went back. An unknown text fails the test. */
const partTexts = [
  'error:',
  String.raw`Stopped\.`,
  String.raw`cannot advance the state commit: (?:git exited with 1(?: \(fatal: failed\))?|branch step failed)\.`,
  String.raw`The state index is locked \(\.factory/\.git/index\.lock\)\.`,
  String.raw`The index entries could not be put back\. Use "git diff --cached"\.`,
  String.raw`cannot write ${path}: disk full\.`,
  String.raw`${path} changed after the write\. Your edit stays\.`,
  String.raw`The last state commit changed\.`,
  String.raw`Lock ${path}: this run no longer holds it\. Another factory command can work in this folder\.`,
  String.raw`Wait for the other command to finish\.`,
  String.raw`Back: (?:none|${item}(?:, ${item})*)\.`,
  String.raw`Files and entries that stay: ${kept}(?:, ${kept})*\.`,
  String.raw`(?:Checked|Built) commit: [0-9a-f]{40}\. In \.factory: ${show}(?:; ${show})*\.`,
  String.raw`Backup ${path} holds the (?:old text of block \w+|files from before the upgrade)\.`,
  String.raw`Check the \.factory/\.git/index\.lock file\.`,
  String.raw`Compare each listed file outside \.factory with the named backup\.`,
  String.raw`\.factory/\.gitignore stays\.`,
  String.raw`The entry in the factory list ${path} stays\.`,
  String.raw`The apply record is saved\.`,
  String.raw`The apply of block \w+ is not complete\.`,
  String.raw`Block \w+ has version \d+, but \.factory/node\.json records version \d+\.`,
  String.raw`The delete guard was not written: the guard folder changed after the plan\.`,
  String.raw`The answer is saved in the owner store\.`,
];
const knownText = new RegExp(String.raw`(?<=^|\s)(?:${partTexts.join('|')})(?=\s|$)`, 'g');

export const expectPartSaveOutput = (output: string): void => {
  expect(output.split(partHint), output).toHaveLength(2);
  expect(output.replace(partHint, '').replace(knownText, '').trim(), output).toBe('');
};
