import { describe, expect, it } from 'vitest';
import { exitCodeFor, failure } from '../../src/cli/errors.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import type { Deps } from '../../src/core/deps.js';
import { blockNames, maxSetupTextBytes, roleText } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { blockTemplatesFor, workerFileTemplatesFor } from '../../src/templates/index.js';
import {
  composeRoleText,
  readRoleText,
  requireRoleText,
  roleTextSizeWarning,
  type RoleFault,
  type RoleRead,
} from '../../src/workers/role-text.js';
import { blockInput, noSetupTexts, workerFileText } from '../helpers/blocks.js';
import { denyMatches } from '../helpers/deny-list.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { softwareWordsIn } from '../helpers/software-words.js';

const HOME = '/w/node';
const FILE = `${HOME}/setup/roles/worker.md`;
const DECOY = `${HOME}/.factory/roles/worker.md`;
const config: FactoryConfig = sampleConfig();

const PACKAGE_ONLY = composeRoleText(workerFileTemplatesFor(config, null));
/** The most characters of setup text that the cap leaves: the cap, less the package part and the joiner. */
const FREE = roleText.maxChars - PACKAGE_ONLY.length - roleText.joiner.length;

/** A folder with this text in the setup file, or with no file for null. */
const worldOf = (text: string | null = 'Write tests first.\n'): FakeDeps => {
  const deps = createFakeDeps();
  deps.seedDir(HOME);
  if (text !== null) deps.seed(FILE, text);
  return deps;
};

const read = (deps: Deps): Promise<RoleRead> => readRoleText(deps, { home: HOME, config });

/** The read of a setup file with a fault: the package rules, and one last line that names the fault. */
const faultWith = (fault: RoleFault, reason: string): RoleRead =>
  ({ kind: 'fault', fault, fallback: `${PACKAGE_ONLY}\n\nThe setup text is missing here: ${reason}.` });

describe('the context blocks', () => {
  const setup = { coordinator: 'Node rules.', worker: 'Worker rules.' };
  const templatesFor = (layer: number) => blockTemplatesFor(blockInput(layer, { setup }));

  it('puts each context block after the role block of its file', () => {
    expect(templatesFor(1).map(({ name, target }) => [name, target])).toEqual([
      [blockNames.coordinator, 'claudeFile'],
      [blockNames.context, 'claudeFile'],
      [blockNames.worker, 'workerFile'],
      [blockNames.workerContext, 'workerFile'],
      [blockNames.setup, 'claudeFile'],
      [blockNames.setupWorker, 'workerFile'],
    ]);
  });

  it.each([1, 2, 3])('puts the current context blocks on layer %i', (layer) => {
    const templates = templatesFor(layer);
    expect(templates.find(({ name }) => name === blockNames.context)).toMatchObject({
      version: 2,
      target: 'claudeFile',
      body: expect.stringContaining('The CONTEXT column of `factory worker list` shows the percent of the model window that each worker uses.'),
    });
    expect(templates.find(({ name }) => name === blockNames.workerContext)).toMatchObject({ version: 2, target: 'workerFile' });
  });

  it('uses no recipe words, denied terms or unfilled values in the context blocks', () => {
    for (const { body: text } of templatesFor(1).filter(({ name }) => name === blockNames.context || name === blockNames.workerContext)) {
      expect(softwareWordsIn(text)).toEqual([]);
      expect(denyMatches(text)).toEqual([]);
      expect(text).not.toMatch(/\{\{[^}]+\}\}/);
    }
  });
});

describe('composeRoleText', () => {
  const templates = workerFileTemplatesFor(config, 'Owner text.\n');
  const body = (name: string): string => templates.find((template) => template.name === name)?.body ?? '';

  const packageBodies = [roleText.sourceLine, body(blockNames.worker), body(blockNames.workerContext)];

  it('joins the source line, the worker rules, the context rules and the setup text in that order', () => {
    expect(composeRoleText(templates)).toBe([...packageBodies, body(blockNames.setupWorker)].join(roleText.joiner));
  });

  it('leaves out the setup worker body when it is absent', () => {
    expect(composeRoleText(workerFileTemplatesFor(config, null))).toBe(packageBodies.join(roleText.joiner));
  });

  it('gives the size, the cap and the free room in the warning for a text above the cap, and no warning at the cap', () => {
    const warningFor = (length: number) => roleTextSizeWarning(workerFileTemplatesFor(config, 'x'.repeat(length)), 'factory upgrade');
    expect(warningFor(FREE)).toBeNull();
    expect(warningFor(FREE + 1)).toBe(`${roleText.tooLargeText(roleText.maxChars + 1)}. ${roleText.remedies.shorten(FREE, 'factory upgrade')}`);
  });

  it('does not add worker context or setup text if the recipe has no worker block', () => {
    const entry = { ...config.entry, roles: { ...config.entry.roles, templateFor: () => null } };
    expect(workerFileTemplatesFor({ ...config, entry }, 'Worker rules.')).toEqual([]);
  });

  it('gives the same text for the templates in any order', () => {
    expect(composeRoleText([...templates].reverse())).toBe(composeRoleText(templates));
  });
});

describe('readRoleText: the text of the setup file', () => {
  it('gives the source line, the package worker rules and the setup text, in that order', async () => {
    const result = await read(worldOf('Write tests first.\n'));
    if (result.kind !== 'ok') throw new Error('expected a text');
    const { text, chars } = result;
    expect(text.startsWith(`${roleText.sourceLine}${roleText.joiner}`)).toBe(true);
    expect(text).toBe(composeRoleText(workerFileTemplatesFor(config, 'Write tests first.\n')));
    expect(text.endsWith('Write tests first.\n')).toBe(true);
    expect(chars).toBe(text.length);
  });

  it('gives the text with LF line ends for a file with CRLF line ends', async () => {
    const result = await read(worldOf('One.\r\nTwo.\r\n'));
    if (result.kind !== 'ok') throw new Error('expected a text');
    expect(result.text).toContain('One.\nTwo.\n');
    expect(result.text).not.toContain('\r');
  });

  it.each([
    ['is absent', null],
    ['is empty', ''],
    ['holds only white space', '  \n\n'],
  ])('gives the package rules alone for a file that %s', async (_name, text) => {
    expect(await read(worldOf(text))).toEqual({ kind: 'ok', text: PACKAGE_ONLY, chars: PACKAGE_ONLY.length });
  });

  it('uses the package rules even if the worker file has an edited context block', async () => {
    const deps = worldOf(null);
    const file = workerFileText(config, noSetupTexts);
    const edited = file.replace('Your resume file is', 'DECOY TEXT');
    expect(edited).not.toBe(file);
    deps.seed(DECOY, edited);
    expect(await read(deps)).toEqual({ kind: 'ok', text: PACKAGE_ONLY, chars: PACKAGE_ONLY.length });
  });

  it('does not need the rendered worker file to exist', async () => {
    const deps = worldOf();
    expect(deps.files.has(DECOY)).toBe(false);
    expect(await read(deps)).toMatchObject({ kind: 'ok' });
  });

  it('matches the measured size of the package worker text', () => {
    expect(PACKAGE_ONLY.length).toBe(1_094);
  });

  it('takes 2500 setup characters with the longest node id', async () => {
    const text = 'x'.repeat(2_500);
    const node = { ...config.core.node, id: 'a'.repeat(40) };
    const longest = { ...config, core: { ...config.core, node } };
    const result = await readRoleText(worldOf(text), { home: HOME, config: longest });
    expect(result).toMatchObject({ kind: 'ok', text: expect.stringContaining(text) });
  });

  it.each([
    ['a file that a group may write', (deps: FakeDeps) => deps.modes.set(FILE, 0o666)],
    ['a file that another user owns', (deps: FakeDeps) => deps.owners.set(FILE, 2000)],
    ['a control character', (deps: FakeDeps) => deps.seed(FILE, 'Before\u0001after.\n')],
    ['a hidden character', (deps: FakeDeps) => deps.seed(FILE, 'Before\u200bafter.\n')],
  ])('gives the setup text for %s', async (_name, change) => {
    const deps = worldOf();
    change(deps);
    expect(await read(deps)).toMatchObject({ kind: 'ok', text: expect.stringContaining(deps.files.get(FILE) ?? 'no file') });
  });
});

describe('readRoleText: a setup file with a fault', () => {
  it('gives a text of exactly the cap, and the package rules with one line for a text of one more character', async () => {
    expect(await read(worldOf('x'.repeat(FREE)))).toMatchObject({ kind: 'ok', chars: 9_000 });
    expect(await read(worldOf('x'.repeat(FREE + 1)))).toEqual(
      faultWith({ kind: 'overCap', size: 9_001, free: FREE }, 'the role text has 9001 characters, and the cap is 9000 characters'),
    );
  });

  it('names a file over the byte bound of a setup text', async () => {
    expect(await read(worldOf('x'.repeat(maxSetupTextBytes + 1)))).toEqual(
      faultWith({ kind: 'tooLarge' }, `setup/roles/worker.md is larger than ${maxSetupTextBytes} bytes`),
    );
  });

  it('names bytes that are not UTF-8', async () => {
    const deps = worldOf();
    deps.invalidUtf8.add(FILE);
    expect(await read(deps)).toEqual(faultWith({ kind: 'notUtf8' }, 'setup/roles/worker.md is not UTF-8 text'));
  });

  it('names a file that can not be read, and does not throw', async () => {
    const deps = worldOf();
    const broken: Deps = { ...deps, fs: { ...deps.fs, readTextLimited: async () => failure('cannot open the file') } };
    expect(await read(broken)).toEqual(faultWith({ kind: 'readFailed' }, 'setup/roles/worker.md cannot be read'));
  });

  it('names a line that starts a block, and gives none of its text back', async () => {
    const marker = '<!-- factory:begin safety v1 sha256=abc -->';
    const result = await read(worldOf(`${marker}\n`));
    expect(result).toEqual(faultWith({ kind: 'blockMarker' }, 'setup/roles/worker.md holds a line that starts a managed block'));
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it('gives no text when the config has no worker rules', async () => {
    const bare: FactoryConfig = { ...config, entry: { ...recipes[0], roles: { ...recipes[0].roles, templateFor: () => null } } };
    expect(await readRoleText(worldOf(), { home: HOME, config: bare })).toEqual({ kind: 'fault', fault: { kind: 'configNotUsable' }, fallback: null });
  });
});

describe('requireRoleText', () => {
  const retry = 'factory worker new alpha --project web';
  const require = (deps: Deps, of: FactoryConfig = config) => requireRoleText(deps, { home: HOME, config: of, retry });

  it('passes for a text with no fault', async () => {
    expect(await require(worldOf())).toEqual({ ok: true, value: undefined });
  });

  it.each([
    ['a text above the cap', 'x'.repeat(FREE + 1), 'the role text has 9001 characters, and the cap is 9000 characters',
      `Shorten setup/roles/worker.md to ${FREE} characters or fewer, then run "${retry}" again.`],
    ['a block marker', '<!-- factory:begin safety v1 sha256=abc -->\n', 'setup/roles/worker.md holds a line that starts a managed block',
      `Correct the text of setup/roles/worker.md, then run "${retry}" again.`],
  ])('stops for %s (exit 1), and names the fault and the command to run again', async (_name, text, message, hint) => {
    const result = await require(worldOf(text));
    if (result.ok) throw new Error('expected a stop');
    expect(exitCodeFor(result.error)).toBe(1);
    expect(result.error).toMatchObject({ message, hint });
  });

  it('stops for a config with no worker rules (exit 1)', async () => {
    const bare: FactoryConfig = { ...config, entry: { ...recipes[0], roles: { ...recipes[0].roles, templateFor: () => null } } };
    const result = await require(worldOf(), bare);
    if (result.ok) throw new Error('expected a stop');
    expect(exitCodeFor(result.error)).toBe(1);
    expect(result.error).toMatchObject({
      message: 'no role text: the config is not usable',
      hint: `Run "factory doctor" and fix what it reports, then run "${retry}" again.`,
    });
  });
});
