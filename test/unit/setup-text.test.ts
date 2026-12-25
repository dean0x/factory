import { describe, expect, it } from 'vitest';
import { failure, type CliError } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { commands, maxSetupTextBytes } from '../../src/names.js';
import { readSetupFile, readSetupTexts, renderableSetupText } from '../../src/state/setup-text.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';

const ROOT = '/w/acme';
const layout = layoutOf(ROOT);

const failureOf = (result: { readonly ok: boolean; readonly error?: CliError }): CliError => {
  if (result.ok || result.error === undefined) throw new Error('expected a refusal');
  return result.error;
};

describe('renderableSetupText', () => {
  it('gives null for an absent text, an empty text and a text of white space only', () => {
    expect(renderableSetupText(null)).toBeNull();
    expect(renderableSetupText('')).toBeNull();
    expect(renderableSetupText(' \n\t\n')).toBeNull();
  });

  it('gives the text as it is when it holds a word', () => {
    expect(renderableSetupText('Be kind.\n')).toBe('Be kind.\n');
  });
});

describe('readSetupFile', () => {
  const read = (deps: Deps) => readSetupFile(deps, layout, layout.setupCoordinatorFile, commands.init);

  it('gives null for a file that is absent', async () => {
    expect(await read(createFakeDeps())).toEqual({ ok: true, value: null });
  });

  it('gives the text of a plain file, with LF line ends', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, 'One.\r\nTwo.\rThree.\n');
    expect(await read(deps)).toEqual({ ok: true, value: 'One.\nTwo.\nThree.\n' });
  });

  it('keeps a tab and a line end, which plain text holds', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, 'A\tB\n');
    expect(await read(deps)).toEqual({ ok: true, value: 'A\tB\n' });
  });

  describe('a file that is a link', () => {
    const linkedTo = (target: string) => {
      const deps = createFakeDeps({ env: { HOME: '/user' }, links: { [layout.setupCoordinatorFile]: target } });
      deps.seed(layout.setupCoordinatorFile, 'Linked text.\n');
      const opened: string[] = [];
      const readTextLimited: typeof deps.fs.readTextLimited = async (path, ...rest) => {
        opened.push(path);
        return deps.fs.readTextLimited(path, ...rest);
      };
      return { deps: { ...deps, fs: { ...deps.fs, readTextLimited } }, opened };
    };

    it('stops for a link into the user settings folder of Claude Code, and reads nothing there', async () => {
      const { deps, opened } = linkedTo('/user/.claude/CLAUDE.md');
      const error = failureOf(await read(deps));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe('setup/coordinator.md leads into the settings folder of Claude Code, or that folder is not known');
      expect(error.hint).toBe('Correct setup/coordinator.md, then run "factory init" again.');
      expect(opened).toEqual([]);
    });

    it('reads a link to another folder', async () => {
      const { deps } = linkedTo('/user/notes/coordinator.md');
      expect(await read(deps)).toEqual({ ok: true, value: 'Linked text.\n' });
    });
  });

  it('refuses a file over the byte bound, and names the bound', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, 'x'.repeat(maxSetupTextBytes + 1));
    const error = failureOf(await read(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toBe(`setup/coordinator.md is larger than ${maxSetupTextBytes} bytes`);
    expect(error.hint).toBe('Correct setup/coordinator.md, then run "factory init" again.');
  });

  it('accepts a file of exactly the byte bound', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, 'x'.repeat(maxSetupTextBytes));
    expect((await read(deps)).ok).toBe(true);
  });

  it.each([
    ['a null byte', 'a\u0000b'],
    ['an escape character', 'a\u001b[31mred'],
    ['a delete character', 'a\u007fb'],
    ['a form feed', 'a\u000cb'],
    ['a variation selector', 'a\u{fe0f}b'],
    ['a variation selector of the supplement', 'a\u{e0100}b'],
    ['a Hangul filler', 'aㅤb'],
  ])('takes %s as the owner wrote it', async (_name, text) => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, text);
    expect(await read(deps)).toEqual({ ok: true, value: text });
  });

  it.each([
    ['a begin marker', '<!-- factory:begin coordinator v1 sha256=abc -->\n'],
    ['an end marker', 'Text.\n<!-- factory:end coordinator -->\n'],
  ])('refuses %s, because it would break the block that holds the text', async (_name, text) => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, text);
    const error = failureOf(await read(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toBe('setup/coordinator.md holds a line that starts a managed block');
  });

  it('accepts a comment that is not a marker of a block', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, '<!-- Write your own text here. -->\n');
    expect((await read(deps)).ok).toBe(true);
  });

  it.each([
    ['bytes that are not UTF-8', 'is not UTF-8 text', (deps: FakeDeps): Deps => {
      deps.invalidUtf8.add(layout.setupCoordinatorFile);
      return deps;
    }],
    ['a read that fails', 'cannot be read', (deps: FakeDeps): Deps =>
      ({ ...deps, fs: { ...deps.fs, readTextLimited: async () => failure('EIO') } })],
    ['a folder in place of the file', 'cannot be read', (deps: FakeDeps): Deps => {
      deps.files.delete(layout.setupCoordinatorFile);
      deps.seedDir(layout.setupCoordinatorFile);
      return deps;
    }],
  ])('stops with exit 1 for %s, and names the file and the command', async (_name, words, change) => {
    const seeded = createFakeDeps();
    seeded.seed(layout.setupCoordinatorFile, 'Text.\n');
    const deps = change(seeded);
    const error = failureOf(await readSetupFile(deps, layout, layout.setupCoordinatorFile, commands.doctor));
    expect(error.kind).toBe('failure');
    expect(error.message).toBe(`setup/coordinator.md ${words}`);
    expect(error.hint).toBe('Correct setup/coordinator.md, then run "factory doctor" again.');
  });
});

describe('readSetupTexts', () => {
  it('gives null for both texts of a factory folder with no setup folder', async () => {
    expect(await readSetupTexts(createFakeDeps(), layout, commands.doctor)).toEqual({
      ok: true,
      value: { coordinator: null, worker: null },
    });
  });

  it('gives each text from its own file', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, 'For the coordinator.\n');
    deps.seed(layout.setupWorkerFile, 'For every worker.\n');
    expect(await readSetupTexts(deps, layout, commands.doctor)).toEqual({
      ok: true,
      value: { coordinator: 'For the coordinator.\n', worker: 'For every worker.\n' },
    });
  });

  it('gives null for a file that holds white space only, so that no block is rendered', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, '\n\n');
    deps.seed(layout.setupWorkerFile, '');
    expect(await readSetupTexts(deps, layout, commands.doctor)).toEqual({ ok: true, value: { coordinator: null, worker: null } });
  });

  it('gives null for the worker text when only the coordinator text is there, and the other way round', async () => {
    const onlyCoordinator = createFakeDeps();
    onlyCoordinator.seed(layout.setupCoordinatorFile, 'A.\n');
    expect(await readSetupTexts(onlyCoordinator, layout, commands.doctor)).toEqual({
      ok: true,
      value: { coordinator: 'A.\n', worker: null },
    });
    const onlyWorker = createFakeDeps();
    onlyWorker.seed(layout.setupWorkerFile, 'B.\n');
    expect(await readSetupTexts(onlyWorker, layout, commands.doctor)).toEqual({
      ok: true,
      value: { coordinator: null, worker: 'B.\n' },
    });
  });

  it('names the worker file when it holds a marker', async () => {
    const deps = createFakeDeps();
    deps.seed(layout.setupCoordinatorFile, 'Fine.\n');
    deps.seed(layout.setupWorkerFile, '<!-- factory:begin worker v1 sha256=abc -->\n');
    const error = failureOf(await readSetupTexts(deps, layout, commands.doctor));
    expect(error.message).toBe('setup/roles/worker.md holds a line that starts a managed block');
  });
});
