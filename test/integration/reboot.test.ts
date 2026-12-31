import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectLaunchRule, hasTmux, isAlive, LIFECYCLE_CASE_MS, SESSIONS, useLab, waitUntilEnded, type Marker } from './lifecycle-lab.js';
import { conversationFileOf } from './harness.js';
import { loadNote } from './load.js';

if (!hasTmux) console.warn('reboot.test.ts is skipped: tmux 3.0 or newer is not installed.');

const lab = useLab();

const resumeIdOf = (argv: readonly string[]): string | undefined => {
  const at = argv.indexOf('--resume');
  return at < 0 ? undefined : argv[at + 1];
};

/** Each marker was resumed: its last launch obeys the rule of every launch, though the tmux server holds a proxy. */
const expectRuleOf = async (...markers: readonly Marker[]): Promise<void> => {
  for (const marker of markers) expectLaunchRule(await lab.argvOf(marker), await lab.proxyOf(marker));
};

describe.skipIf(!hasTmux)('factory reboot (built binary, separate tmux server)', () => {
  it('ends the session and starts it again with the coordinator and each worker resumed by its id, and leaves another session alone', async () => {
    await lab.node();
    const bystander = await lab.bystander();
    const before = await lab.workerPanes();
    expect(before).toHaveLength(2);

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Stopped the workers: alpha, beta.');
    expect(result.stdout).toContain('Started the session demo again.');
    expect(result.stdout).toContain(
      'The coordinator resumes its earlier conversation.',
    );
    expect(result.stdout).toContain('Resumed the workers: alpha, beta.');

    for (const fact of before) expect(await waitUntilEnded(fact.pid), loadNote()).toBe(true);
    expect(await lab.hasSession('demo')).toBe(true);
    expect(resumeIdOf(await lab.argvOf('demo'))).toBe(SESSIONS.demo);
    expect(resumeIdOf(await lab.argvOf('alpha'))).toBe(SESSIONS.alpha);
    expect(resumeIdOf(await lab.argvOf('beta'))).toBe(SESSIONS.beta);
    await expectRuleOf('demo', 'alpha', 'beta');
    expect(await lab.launchCount('demo')).toBe(2);
    expect(await lab.launchCount('alpha')).toBe(2);
    expect(await lab.launchCount('beta')).toBe(2);
    expect(await lab.livePaneOf('alpha')).toBeDefined();
    expect(await lab.livePaneOf('beta')).toBeDefined();
    expect(await lab.hasSession('bystander')).toBe(true);
    expect(isAlive(bystander)).toBe(true);
  }, LIFECYCLE_CASE_MS);

  it('sends the continue line to a busy worker only, and the record of the run says so', async () => {
    await lab.node();
    expect((await lab.event('alpha', 'UserPromptSubmit')).code).toBe(0);

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Stopped the workers: alpha (it was busy), beta.');
    expect(result.stderr).toContain('alpha is back. It was busy and got the line to continue.');
    expect(result.stderr).toContain('beta is back. It was idle.');

    const lineWords = async (marker: Marker): Promise<number> =>
      (await lab.argvOf(marker)).filter((word) => word.startsWith('factory: ')).length;
    expect(await lineWords('alpha')).toBe(1);
    expect(await lineWords('beta')).toBe(0);
    expect(await lineWords('demo')).toBe(0);
    const record = JSON.parse(await readFile(join(lab.stateOf(), 'state', 'recovery-run.json'), 'utf8')) as {
      readonly command: string;
      readonly state: string;
      readonly rows: readonly { readonly id: string; readonly line: string; readonly result: string }[];
    };
    expect({ command: record.command, state: record.state }).toEqual({ command: 'reboot', state: 'done' });
    expect(record.rows.map(({ id, line, result: ended }) => ({ id, line, result: ended }))).toEqual([
      { id: 'demo', line: 'none', result: 'back' },
      { id: 'alpha', line: 'sent', result: 'back' },
      { id: 'beta', line: 'none', result: 'back' },
    ]);
  }, LIFECYCLE_CASE_MS);

  it('stops and starts only the workers, and keeps the session and the coordinator pane, when it runs in a pane of the session', async () => {
    await lab.node();
    const coordinator = await lab.coordinatorPane();
    expect(coordinator).toMatch(/^%\d+$/);
    const before = await lab.workerPanes();

    const result = await lab.factory('reboot', [], { TMUX_PANE: coordinator });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Kept the session demo and the coordinator pane.');
    expect(result.stdout).toContain('Resumed the workers: alpha, beta.');

    for (const fact of before) expect(await waitUntilEnded(fact.pid), loadNote()).toBe(true);
    expect(await lab.hasSession('demo')).toBe(true);
    expect(await lab.coordinatorPane()).toBe(coordinator);
    expect(await lab.launchCount('demo')).toBe(1);
    expect(await lab.launchCount('alpha')).toBe(2);
    expect(await lab.launchCount('beta')).toBe(2);
    expect(resumeIdOf(await lab.argvOf('alpha'))).toBe(SESSIONS.alpha);
    await expectRuleOf('alpha', 'beta');
  }, LIFECYCLE_CASE_MS);

  it('exits 3 when the new pane of a worker waits on a folder trust question, and the remedy names the pane and watch command', async () => {
    await lab.node();
    await writeFile(join(lab.outDir, 'trust-question-beta'), '');

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(3);
    expect(result.stdout).toContain('Resumed the workers: alpha.');
    expect(result.stdout).toContain('Did not start again: beta.');
    const beta = await lab.livePaneOf('beta');
    expect(beta).toBeDefined();
    expect(result.stderr).toContain(`the pane ${beta?.pane} of the worker beta waits on a folder trust question`);
    expect(result.stderr).toContain(
      `The owner answers each folder trust question in the pane ${beta?.pane}. Then run "factory watch ${beta?.pane}".`,
    );
    expect(await lab.launchCount('beta')).toBe(2);
  }, LIFECYCLE_CASE_MS);

  it('names the pane of a coordinator that waits on a folder question', async () => {
    await lab.node();
    expect((await lab.factory('shutdown')).code).toBe(0);
    await writeFile(join(lab.outDir, 'trust-question-demo'), '');

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(3);
    const pane = await lab.coordinatorPane();
    expect(result.stderr).toContain(`The coordinator waits on a folder question. Answer the folder question in pane ${pane}.`);
  }, LIFECYCLE_CASE_MS);

  it('starts a new conversation for the coordinator and a worker that never got a prompt, and resumes the other worker', async () => {
    await lab.node();
    for (const marker of ['demo', 'alpha'] as const) await unlink(conversationFileOf(lab.box, SESSIONS[marker]));

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Resumed the workers: beta.');
    expect(result.stdout).toContain('Started with a new conversation: alpha.');
    expect(result.stderr).toContain('A new conversation starts for the coordinator:');
    expect(result.stderr).toContain('A new conversation starts for the worker alpha:');
    expect(await lab.argvOf('demo')).not.toContain('--resume');
    expect(await lab.argvOf('alpha')).not.toContain('--resume');
    expect(resumeIdOf(await lab.argvOf('beta'))).toBe(SESSIONS.beta);
    expect(await lab.livePaneOf('alpha')).toBeDefined();
  }, LIFECYCLE_CASE_MS);

  it('exits 3 and stops nothing when one worker has no session id that it may resume', async () => {
    await lab.node();
    const before = await lab.workerPanes();
    await unlink(lab.pointerOf('beta'));

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(3);
    expect(result.stderr).toContain('beta');
    expect(await lab.hasSession('demo')).toBe(true);
    expect(await lab.workerPanes()).toEqual(before);
    for (const fact of before) expect(isAlive(fact.pid)).toBe(true);
    expect(await lab.launchCount('demo')).toBe(1);
  }, LIFECYCLE_CASE_MS);

  it('exits 3 and ends nothing for a session of the same name that belongs to another home', async () => {
    await lab.init();
    const made = await lab.tmux(['new-session', '-d', '-s', 'demo', '-P', '-F', '#{pane_pid}', 'sleep 300']);
    expect(made.code, made.stderr).toBe(0);
    const pid = Number(made.stdout.trim());
    const other = join(lab.box.root, 'other-home');
    expect((await lab.tmux(['set-option', '-t', '=demo:', '@factory_home', other])).code).toBe(0);

    const result = await lab.factory('reboot');
    expect(result.code, result.stderr).toBe(3);
    expect(result.stderr).toContain('factory shutdown');
    expect(await lab.hasSession('demo')).toBe(true);
    expect(isAlive(pid)).toBe(true);
  }, LIFECYCLE_CASE_MS);
});
