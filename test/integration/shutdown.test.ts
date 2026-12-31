import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shellWord } from '../../src/core/shell-word.js';
import { hasTmux, isAlive, LIFECYCLE_CASE_MS, useLab, waitUntilEnded } from './lifecycle-lab.js';
import { loadNote, scaled } from './load.js';

if (!hasTmux) console.warn('shutdown.test.ts is skipped: tmux 3.0 or newer is not installed.');

const lab = useLab();

describe.skipIf(!hasTmux)('factory shutdown (built binary, separate tmux server)', () => {
  it('stops each worker, also one whose session works, ends the session by its name, makes no commit, and leaves a session of another user and its program running', async () => {
    await lab.node();
    expect((await lab.event('alpha', 'UserPromptSubmit')).code).toBe(0);
    const bystander = await lab.bystander();
    const pids = (await lab.workerPanes()).map((fact) => fact.pid);
    expect(pids).toHaveLength(2);
    const log = (await lab.box.git(lab.stateOf(), ['log', '--format=%H'])).stdout;

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Stopped the workers: alpha (it was busy), beta.');
    expect(result.stdout).toContain('Ended the tmux session demo.');

    expect(await lab.hasSession('demo')).toBe(false);
    for (const pid of pids) expect(await waitUntilEnded(pid), loadNote()).toBe(true);
    expect(await lab.hasSession('bystander')).toBe(true);
    expect(isAlive(bystander)).toBe(true);
    expect((await lab.box.git(lab.stateOf(), ['log', '--format=%H'])).stdout).toBe(log);
  }, LIFECYCLE_CASE_MS);

  it('lists what ends: the dry run stops nothing, and a real run prints the list first and keeps its JSON', async () => {
    await lab.node();
    expect((await lab.event('alpha', 'UserPromptSubmit')).code).toBe(0);
    const copy = join(lab.box.node, 'work-copies', 'web', 'alpha');
    expect((await lab.box.git(copy, ['commit', '--allow-empty', '-q', '-m', 'work on no remote'])).code).toBe(0);

    const dry = await lab.factory('shutdown', ['--dry-run']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('Dry run: nothing stops and no file changes.\nThis ends the session demo:\n');
    expect(dry.stdout).toMatch(/^alpha +busy +worker\/alpha +0 files +1 commit /m);
    expect(await lab.hasSession('demo')).toBe(true);
    expect(await lab.workerPanes()).toHaveLength(2);

    const result = await lab.factory('shutdown', ['--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ running: true, workers: ['alpha', 'beta'] });
    expect(result.stderr).toMatch(/^alpha +busy +worker\/alpha /m);
    expect(await lab.hasSession('demo')).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('names a pane that a person opened, with its program, and no pane that factory opened', async () => {
    await lab.node();
    const made = await lab.tmux(['new-window', '-d', '-t', '=demo:', '-n', 'bench', '-P', '-F', '#{pane_id}', 'sleep', '300']);
    expect(made.code, made.stderr).toBe(0);

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Panes that end with the session: ${made.stdout.trim()} (sleep).\n`);
    expect(await lab.hasSession('demo')).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('names the empty pane of the workers window when a person runs a shell script in it', async () => {
    await lab.node();
    const listed = await lab.tmux(['list-panes', '-s', '-t', '=demo:', '-F', '#{pane_id} #{@factory_spare}']);
    const [spare = ''] = listed.stdout.split('\n').find((line) => line.endsWith(' 1'))?.split(' ') ?? [];
    expect(spare).toMatch(/^%\d+$/);
    const script = join(lab.outDir, 'job.sh');
    await writeFile(script, `#!/bin/bash\necho started > ${shellWord(join(lab.outDir, 'job-started'))}\nsleep 300\n`);
    await chmod(script, 0o755);
    expect((await lab.tmux(['send-keys', '-t', spare, shellWord(script), 'Enter'])).code).toBe(0);
    await lab.waitForFile('job-started');

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Panes that end with the session: ${spare} (bash).\n`);
    expect(await lab.hasSession('demo')).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('ends the program of the coordinator pane with TERM before it ends the session', async () => {
    await writeFile(join(lab.outDir, 'record-term-demo'), '');
    await lab.node();

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Ended the tmux session demo.');
    expect(await lab.hasSession('demo')).toBe(false);
    expect(await readFile(join(lab.outDir, 'termed-demo'), 'utf8')).toBe('termed\n');
  }, LIFECYCLE_CASE_MS);

  it('names the unsent text of the input box of a worker and of the coordinator, with the pane', async () => {
    await writeFile(join(lab.outDir, 'draft-alpha'), 'half a thought');
    await writeFile(join(lab.outDir, 'draft-demo'), 'ask the owner');
    await lab.node();
    const alpha = (await lab.livePaneOf('alpha'))?.pane ?? '';
    const coordinator = await lab.coordinatorPane();
    for (const [pane, draft] of [[alpha, 'half a thought'], [coordinator, 'ask the owner']] as const) {
      await expect.poll(async () => (await lab.tmux(['capture-pane', '-p', '-t', pane])).stdout, { timeout: scaled(10_000) }).toContain(draft);
    }

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `Deleted the draft in the input box of ${alpha}: half a thought\nDeleted the draft in the input box of ${coordinator}: ask the owner\n`,
    );
    expect(await lab.hasSession('demo')).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('says that nothing runs and exits 0 when no session runs, also on a second run', async () => {
    await lab.node();
    expect((await lab.factory('shutdown')).code).toBe(0);
    const again = await lab.factory('shutdown');
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain('Nothing runs: the tmux session demo does not run.');
  }, LIFECYCLE_CASE_MS);

  it('stops a worker whose state is not known too', async () => {
    await lab.node({ sessions: ['beta', 'demo'] });
    const before = await lab.workerPanes();
    expect(before).toHaveLength(2);

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Stopped the workers: alpha (state not known), beta.');
    expect(await lab.hasSession('demo')).toBe(false);
    for (const { pid } of before) expect(await waitUntilEnded(pid), loadNote()).toBe(true);
  }, LIFECYCLE_CASE_MS);

  it('leaves a factory with a similar name alone, with its own session and also when its own session does not run', async () => {
    await lab.node();
    const made = await lab.tmux(['new-session', '-d', '-s', 'demo-2', '-P', '-F', '#{pane_pid}', 'sleep 300']);
    expect(made.code, made.stderr).toBe(0);
    const pid = Number(made.stdout.trim());
    const other = join(lab.box.root, 'other-node');
    expect((await lab.tmux(['set-option', '-t', '=demo-2:', '@factory_home', other])).code).toBe(0);
    expect((await lab.tmux(['set-option', '-p', '-t', '=demo-2:', '@worker', 'alpha'])).code).toBe(0);

    for (const text of ['Ended the tmux session demo.', 'Nothing runs: the tmux session demo does not run.']) {
      const result = await lab.factory('shutdown');
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(text);
      expect(await lab.hasSession('demo')).toBe(false);
      expect(await lab.hasSession('demo-2')).toBe(true);
      expect(isAlive(pid)).toBe(true);
    }
  }, LIFECYCLE_CASE_MS);

  it('exits 3 and keeps a session of the same name that has no home option', async () => {
    await lab.init();
    const made = await lab.tmux(['new-session', '-d', '-s', 'demo', '-P', '-F', '#{pane_pid}', 'sleep 300']);
    expect(made.code, made.stderr).toBe(0);
    const pid = Number(made.stdout.trim());

    const result = await lab.factory('shutdown');
    expect(result.code, result.stderr).toBe(3);
    expect(await lab.hasSession('demo')).toBe(true);
    expect(isAlive(pid)).toBe(true);
  }, LIFECYCLE_CASE_MS);
});
