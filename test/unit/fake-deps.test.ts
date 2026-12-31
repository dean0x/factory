import { describe, expect, it } from 'vitest';
import { createFakeDeps } from '../helpers/fake-deps.js';

describe('fake deps: a read from the end', () => {
  it('returns the last bytes, even when a character is cut', async () => {
    const deps = createFakeDeps();
    deps.seed('/tail', 'abcédef');
    expect(await deps.fs.readTail('/tail', 4)).toEqual({ ok: true, value: { text: '�def', cut: true } });
    expect(await deps.fs.readTail('/tail', 8)).toEqual({ ok: true, value: { text: 'abcédef', cut: false } });
  });

  it('distinguishes a missing file from a linked file', async () => {
    const deps = createFakeDeps({ links: { '/link': '/tail' } });
    deps.seed('/tail', 'test');
    expect(await deps.fs.readTail('/missing', 8)).toEqual({ ok: true, value: null });
    expect(await deps.fs.readTail('/link', 8)).toEqual({ ok: true, value: { text: 'test', cut: false } });
    expect(await deps.fs.readTail('/tail', -1)).toMatchObject({ ok: false });
  });
});

describe('fake deps: an append of one line', () => {
  it('creates a private file and appends without it replacing the first line', async () => {
    const deps = createFakeDeps();
    deps.seedDir('/notes');
    const file = '/notes/notes.md';
    expect(await deps.fs.appendLine(file, 'First')).toEqual({ ok: true, value: undefined });
    expect(await deps.fs.appendLine(file, 'Second')).toEqual({ ok: true, value: undefined });
    expect(deps.files.get(file)).toBe('First\nSecond\n');
    expect(deps.modes.get(file)).toBe(0o600);
  });

  it('follows a link and does not replace a folder', async () => {
    const deps = createFakeDeps({ links: { '/link': '/notes' } });
    deps.seed('/notes', 'First\n');
    deps.seedDir('/folder');
    expect(await deps.fs.appendLine('/link', 'Second')).toEqual({ ok: true, value: undefined });
    expect(await deps.fs.appendLine('/folder', 'Second')).toMatchObject({ ok: false });
    expect(deps.files.get('/notes')).toBe('First\nSecond\n');
  });
});

describe('fake deps: run with the terminal', () => {
  it('records the options and the extra environment of each call, and no options for a call that gave none', async () => {
    const deps = createFakeDeps();
    await deps.runAttached('tmux', ['attach']);
    await deps.runAttached('npm', ['test'], { held: true, extraEnv: { TOKEN: 't-1' } });
    expect(deps.attached).toEqual([
      { command: 'tmux', args: ['attach'] },
      { command: 'npm', args: ['test'], options: { held: true, extraEnv: { TOKEN: 't-1' } } },
    ]);
    expect(deps.attached[0]).not.toHaveProperty('options');
  });

  it('ends with exit code 0 by default', async () => {
    expect(await createFakeDeps().runAttached('tmux', [])).toEqual({ kind: 'code', code: 0 });
  });

  it('returns a scripted signal end as it is, and hands the call to the script', async () => {
    const seen: string[] = [];
    const deps = createFakeDeps({
      runAttached: (call) => {
        seen.push(call.command);
        return { kind: 'signal', signal: 'SIGTERM', number: 15 };
      },
    });
    expect(await deps.runAttached('npm', ['test'], { held: true })).toEqual({ kind: 'signal', signal: 'SIGTERM', number: 15 });
    expect(seen).toEqual(['npm']);
  });
});

describe('fake deps: the lines that a command prints at once', () => {
  it('keeps a note apart from the warnings', () => {
    const deps = createFakeDeps();
    deps.note('alpha is back.');
    deps.warn('beta is not back.');
    expect({ noted: deps.noted, warned: deps.warned }).toEqual({ noted: ['alpha is back.'], warned: ['beta is not back.'] });
  });
});
