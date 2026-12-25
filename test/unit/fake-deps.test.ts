import { describe, expect, it } from 'vitest';
import { createFakeDeps } from '../helpers/fake-deps.js';

describe('fake deps: a read from the end', () => {
  it('returns the last bytes, even when a character is cut', async () => {
    const deps = createFakeDeps();
    deps.seed('/tail', 'abcédef');
    expect(await deps.fs.readTail('/tail', 4)).toEqual({ ok: true, value: { text: '�def', cut: true } });
    expect(await deps.fs.readTail('/tail', 8)).toEqual({ ok: true, value: { text: 'abcédef', cut: false } });
  });

  it('distinguishes a missing file from a link', async () => {
    const deps = createFakeDeps({ links: { '/link': '/tail' } });
    deps.seed('/tail', 'test');
    expect(await deps.fs.readTail('/missing', 8)).toEqual({ ok: true, value: null });
    expect(await deps.fs.readTail('/link', 8)).toMatchObject({ ok: false });
    expect(await deps.fs.readTail('/tail', -1)).toMatchObject({ ok: false });
  });
});

describe('fake deps: run with the terminal', () => {
  it('records the options and the extra environment of each call, and no options for a call that gave none', async () => {
    const deps = createFakeDeps();
    await deps.runAttached('tmux', ['attach']);
    await deps.runAttached('npm', ['test'], { held: true, maxMs: 1000, killGraceMs: 10, extraEnv: { TOKEN: 't-1' } });
    expect(deps.attached).toEqual([
      { command: 'tmux', args: ['attach'] },
      { command: 'npm', args: ['test'], options: { held: true, maxMs: 1000, killGraceMs: 10, extraEnv: { TOKEN: 't-1' } } },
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
