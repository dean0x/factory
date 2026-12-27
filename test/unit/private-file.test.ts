import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { preparePrivateFolder, readPrivateFile, readPrivateText } from '../../src/core/private-file.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';

const FOLDER = '/s/factory';
const FILE = `${FOLDER}/x.json`;

const withFile = (): FakeDeps => {
  const deps = createFakeDeps();
  deps.seed(FILE, 'text\n');
  return deps;
};

describe('private file', () => {
  it('reads the text with the time of the last change, and gives null for a file that is not there', async () => {
    const deps = withFile();
    deps.mtimes.set(FILE, 1_234);
    expect(await readPrivateFile(deps, FILE, 100)).toEqual({ ok: true, value: { text: 'text\n', mtimeMs: 1_234 } });
    expect(await readPrivateFile(deps, `${FOLDER}/none`, 100)).toEqual({ ok: true, value: null });
  });

  it('reads a file and a folder of any mode', async () => {
    const deps = withFile();
    deps.modes.set(FOLDER, 0o777);
    deps.modes.set(FILE, 0o666);
    expect(await readPrivateText(deps, FILE, 100)).toEqual({ ok: true, value: 'text\n' });
  });

  it('gives the reason for a file over the limit and for a folder in place of the file', async () => {
    const deps = withFile();
    deps.seedDir(`${FOLDER}/dir`);
    expect(await readPrivateFile(deps, FILE, 3)).toMatchObject({ ok: false, error: expect.stringContaining('larger than 3 bytes') });
    expect(await readPrivateFile(deps, `${FOLDER}/dir`, 100)).toEqual({ ok: false, error: 'it is not a file' });
  });

  it('makes the folder with mode 700, and leaves the mode of a folder that is there', async () => {
    const deps = createFakeDeps();
    expect(await preparePrivateFolder(deps, FILE)).toEqual({ ok: true, value: undefined });
    expect(deps.modes.get(FOLDER)).toBe(0o700);
    deps.modes.set(FOLDER, 0o755);
    expect(await preparePrivateFolder(deps, FILE)).toEqual({ ok: true, value: undefined });
    expect(deps.modes.get(FOLDER)).toBe(0o755);
  });

  it('gives the failure of a folder that cannot be made', async () => {
    const deps = createFakeDeps();
    const blocked: FakeDeps = { ...deps, fs: { ...deps.fs, mkdir: async () => failure('disk full') } };
    expect(await preparePrivateFolder(blocked, FILE)).toMatchObject({ ok: false, error: { message: 'disk full' } });
  });
});
