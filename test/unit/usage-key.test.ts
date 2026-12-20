import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { layoutOf } from '../../src/state/layout.js';
import { keyOf, parseHomeTag, readHomeTag, sourceOf, writeHomeTag } from '../../src/workers/usage-key.js';
import { createFakeDeps } from '../helpers/fake-deps.js';

const tag = '0a1b2c3d';
const parsedTag = () => {
  const parsed = parseHomeTag(tag);
  if (!parsed.ok) throw new Error('Expected a valid fixture tag.');
  return parsed.value;
};

const tagFileOf = (home: string) => join(layoutOf(home).runtimeDir, 'home-tag');

describe('meter names', () => {
  it('uses the tag in the full source and item key', () => {
    const homeTag = parsedTag();
    expect(sourceOf(homeTag)).toEqual({ ok: true, value: 'factory-0a1b2c3d' });
    expect(keyOf(homeTag, 'B-1')).toEqual({ ok: true, value: 'factory:0a1b2c3d:B-1' });
  });

  it('accepts all allowed characters in a full key of 64 characters', () => {
    const id = `A.z_0:-${'x'.repeat(40)}`;
    const key = `factory:0a1b2c3d:${id}`;
    expect(key).toHaveLength(64);
    expect(keyOf(parsedTag(), id)).toEqual({ ok: true, value: key });
  });

  it.each(['x'.repeat(48), 'B/1', 'B-1\n'])('refuses the full key for %j with no fallback', (id) => {
    expect(keyOf(parsedTag(), id)).toEqual({ ok: false, error: 'invalid_meter_label' });
  });

  it('does not accept a file line ending as part of a tag', () => {
    expect(parseHomeTag(`${tag}\n`)).toEqual({ ok: false, error: 'invalid_home_tag' });
  });
});

describe('writeHomeTag', () => {
  it('stores a tag once with an atomic write and reuses it', async () => {
    const deps = createFakeDeps();
    const { stateDir } = layoutOf(deps.cwd);
    await deps.fs.mkdir(stateDir);

    const first = await writeHomeTag(deps, deps.cwd);
    expect(first).toEqual({ ok: true, value: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(await writeHomeTag(deps, deps.cwd)).toEqual(first);
    expect(await readHomeTag(deps, deps.cwd)).toBe(first.ok ? first.value : null);
    expect(deps.atomicWrites).toEqual([tagFileOf(deps.cwd)]);
  });

  it('keeps a tag another sync stored before the file lock was taken', async () => {
    const deps = createFakeDeps();
    const file = tagFileOf(deps.cwd);
    await deps.fs.mkdir(layoutOf(deps.cwd).runtimeDir);
    const fs = { ...deps.fs, writeTextExclusive: async (...args: Parameters<typeof deps.fs.writeTextExclusive>) => {
      deps.seed(file, tag);
      return deps.fs.writeTextExclusive(...args);
    } };
    expect(await writeHomeTag({ ...deps, fs }, deps.cwd)).toEqual({ ok: true, value: tag });
    expect(deps.files.get(file)).toBe(tag);
    expect(deps.atomicWrites).toEqual([]);
  });

  it('does not store or return a tag when the atomic write fails', async () => {
    const deps = createFakeDeps();
    await deps.fs.mkdir(layoutOf(deps.cwd).stateDir);
    const fs = { ...deps.fs, writeTextAtomic: async () => failure('No space left.') };
    expect(await writeHomeTag({ ...deps, fs }, deps.cwd)).toEqual(failure('No space left.'));
    expect(await readHomeTag(deps, deps.cwd)).toBeNull();
    expect(await writeHomeTag(deps, deps.cwd)).toMatchObject({ ok: true });
  });

  it.each(['state', 'runtime', 'file'] as const)('does not write a tag through a link at the %s path', async (part) => {
    const home = createFakeDeps().cwd;
    const { stateDir, runtimeDir } = layoutOf(home);
    const paths = { state: stateDir, runtime: runtimeDir, file: tagFileOf(home) };
    const deps = createFakeDeps({ links: { [paths[part]]: join(home, 'other') } });
    await deps.fs.mkdir(runtimeDir);
    expect(await writeHomeTag(deps, home)).toMatchObject({ ok: false, error: {
      message: 'The local meter tag is invalid.', hint: 'Check the home-tag file. Then run "factory usage refresh".',
    } });
    expect(deps.atomicWrites).toEqual([]);
  });

  it('refuses to replace an invalid existing tag', async () => {
    const deps = createFakeDeps();
    const file = tagFileOf(deps.cwd);
    deps.seed(file, tag.toUpperCase());

    expect(await writeHomeTag(deps, deps.cwd)).toEqual({ ok: false, error: expect.objectContaining({
      message: 'The local meter tag is invalid.', hint: 'Check the home-tag file. Then run "factory usage refresh".',
    }) });
    expect(deps.files.get(file)).toBe(tag.toUpperCase());
  });
});

describe('readHomeTag', () => {
  it.each([tag, `${tag}\n`])('reads the tag %j without a write or a process call', async (text) => {
    const deps = createFakeDeps();
    const home = deps.cwd;
    const file = tagFileOf(home);
    deps.seed(file, text);

    expect(await readHomeTag(deps, home)).toBe(tag);
    expect([...deps.files]).toEqual([[file, text]]);
    expect(deps.atomicWrites).toEqual([]);
    expect(deps.randomTexts).toEqual([]);
    expect(deps.calls).toEqual([]);
  });

  it('returns no tag for this node when only another node has a tag', async () => {
    const deps = createFakeDeps();
    const home = deps.cwd;
    const otherFile = tagFileOf(join(home, 'other'));
    deps.seed(otherFile, tag);
    const folders = [...deps.dirs];

    expect(await readHomeTag(deps, home)).toBeNull();
    expect([...deps.files]).toEqual([[otherFile, tag]]);
    expect([...deps.dirs]).toEqual(folders);
    expect(deps.atomicWrites).toEqual([]);
    expect(deps.randomTexts).toEqual([]);
    expect(deps.calls).toEqual([]);
  });

  it.each(['0A1b2c3d', '0g1b2c3d', '0a1b2c3', '0a1b2c3dd', `${tag}\n\n`, `${tag} `])(
    'returns no tag for invalid text %j and leaves it intact',
    async (text) => {
      const deps = createFakeDeps();
      const home = deps.cwd;
      const file = tagFileOf(home);
      deps.seed(file, text);

      expect(await readHomeTag(deps, home)).toBeNull();
      expect(deps.files.get(file)).toBe(text);
      expect(deps.atomicWrites).toEqual([]);
    },
  );

  it.each(['state', 'runtime', 'file'] as const)('does not read the tag through a link at the %s path', async (part) => {
    const home = createFakeDeps().cwd;
    const { stateDir, runtimeDir } = layoutOf(home);
    const file = tagFileOf(home);
    const substitute = join(home, 'other');
    const paths = { state: stateDir, runtime: runtimeDir, file };
    const deps = createFakeDeps({ links: { [paths[part]]: substitute } });
    deps.seed(file, tag);

    expect(await readHomeTag(deps, home)).toBeNull();
  });

  it('returns no tag if the tag file cannot be read', async () => {
    const deps = createFakeDeps();
    const home = deps.cwd;
    deps.seed(tagFileOf(home), tag);

    const fs = { ...deps.fs, readTextLimited: async () => failure('Cannot read the file.') };
    expect(await readHomeTag({ ...deps, fs }, home)).toBeNull();
  });
});
