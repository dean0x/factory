import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasTmux, isAlive, LIFECYCLE_CASE_MS, SESSIONS, useLab, waitUntilEnded, type Marker } from './lifecycle-lab.js';
import { loadNote } from './load.js';

if (!hasTmux) console.warn('dismiss.test.ts is skipped: tmux 3.0 or newer is not installed.');

const lab = useLab();

const copyOf = (id: string): string => join(lab.box.node, 'work-copies', 'web', id);
const cloneOf = (): string => join(lab.box.node, 'web');
const recordDirOf = (id: string): string => join(lab.box.node, '.factory', 'workers', id);
const lineOf = (marker: Marker): string => join(lab.box.node, '.factory', 'state', 'heartbeat', SESSIONS[marker]);

/** Nothing of the worker changed: its work copy, its record, its last-seen line and its live pane are there. */
const expectIntact = async (id: Marker): Promise<void> => {
  expect(existsSync(copyOf(id))).toBe(true);
  expect(existsSync(recordDirOf(id))).toBe(true);
  expect(existsSync(lineOf(id))).toBe(true);
  const pane = await lab.livePaneOf(id);
  expect(pane).toBeDefined();
  expect(isAlive(pane?.pid ?? 0)).toBe(true);
};

/** Commits in the work copy of a worker, so that its branch holds a commit that the remote does not hold. */
const commitWork = async (id: string): Promise<void> => {
  const committed = await lab.box.git(copyOf(id), ['commit', '--allow-empty', '-q', '-m', 'work of the worker']);
  expect(committed.code, committed.stderr).toBe(0);
};

/** Puts a git in front of the real one that writes `file` right before a removal of a work copy: the look of factory did not see it. */
const writeBeforeRemoval = async (file: string): Promise<void> => {
  const bin = join(lab.box.root, 'bin');
  const script = [
    '#!/bin/sh',
    'PATH="${PATH#*:}"',
    'case "$*" in',
    `  *" worktree remove "*) printf 'after the look\\n' > '${file}' ;;`,
    'esac',
    'exec git "$@"',
    '',
  ].join('\n');
  await writeFile(join(bin, 'git'), script);
  await chmod(join(bin, 'git'), 0o755);
};

describe.skipIf(!hasTmux)('factory dismiss loses no commit and no changed file (built binary, separate tmux server)', () => {
  it('prints the dry run, names the ignored settings file that the removal deletes, and changes nothing', async () => {
    await lab.node();
    const before = await lab.workerPanes();

    const result = await lab.factory('dismiss', ['alpha']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Would end the pane');
    expect(result.stdout).toContain('work-copies/web/alpha');
    expect(result.stdout).toContain('dismiss alpha --yes');
    expect(result.stdout).toMatch(/The removal deletes \d+ ignored files?: .*\.claude/);
    expect(await lab.workerPanes()).toEqual(before);
    await expectIntact('alpha');
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('ends the pane, removes the work copy that holds the excluded settings file, deletes the record and the line, keeps the branch and the primary clone, and leaves the other worker alone', async () => {
    await lab.node();
    const pane = await lab.livePaneOf('alpha');
    expect(pane).toBeDefined();
    expect(existsSync(join(copyOf('alpha'), '.claude', 'settings.local.json'))).toBe(true);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Removed the work copy');
    expect(result.stdout).toMatch(/The removal deleted \d+ ignored files?: .*\.claude/);
    expect(result.stdout).toMatch(/The branch worker\/alpha stays at the commit [0-9a-f]{40}\./);
    expect(result.stdout).not.toMatch(/force|branch -D/);

    expect(await waitUntilEnded(pane?.pid ?? 0), loadNote()).toBe(true);
    expect(await lab.livePaneOf('alpha')).toBeUndefined();
    expect(existsSync(copyOf('alpha'))).toBe(false);
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
    expect(existsSync(lineOf('alpha'))).toBe(false);
    expect(existsSync(join(cloneOf(), '.git'))).toBe(true);
    const branch = await lab.box.git(cloneOf(), ['branch', '--list', 'worker/alpha']);
    expect(branch.stdout).toContain('worker/alpha');
    await expectIntact('beta');
    const status = await lab.factory('status');
    expect(status.stdout).not.toMatch(/\balpha\b/);
    expect(status.stdout).toMatch(/\bbeta\b/);
  }, LIFECYCLE_CASE_MS);

  it('prints STUCK and keeps the file when the work copy has an untracked file', async () => {
    await lab.node();
    await writeFile(join(copyOf('alpha'), 'notes.txt'), 'not committed\n');

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^\[FAIL\] STUCK: .*notes\.txt/m);
    expect(await readFile(join(copyOf('alpha'), 'notes.txt'), 'utf8')).toBe('not committed\n');
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('frees a worker whose commit is not on the remote, and the commit stays on its branch in the clone', async () => {
    await lab.node();
    await commitWork('alpha');
    const head = (await lab.box.git(copyOf('alpha'), ['rev-parse', 'HEAD'])).stdout.trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`The branch worker/alpha stays at the commit ${head}.`);
    expect(existsSync(copyOf('alpha'))).toBe(false);
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
    const kept = await lab.box.git(cloneOf(), ['rev-parse', '--verify', 'refs/heads/worker/alpha']);
    expect(kept.stdout.trim()).toBe(head);
    const message = await lab.box.git(cloneOf(), ['log', '-1', '--format=%s', head]);
    expect(message.stdout.trim()).toBe('work of the worker');
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('moves the inbox and the notes to a free folder of the reviews', async () => {
    await lab.node();
    const reviews = join(lab.box.node, '.factory', 'reviews');
    await mkdir(join(reviews, 'alpha'), { recursive: true });
    await writeFile(join(reviews, 'alpha', 'notes.md'), 'earlier notes\n');
    await mkdir(join(recordDirOf('alpha'), 'inbox'), { recursive: true });
    await writeFile(join(recordDirOf('alpha'), 'inbox', 'review.md'), 'a review\n');
    await writeFile(join(recordDirOf('alpha'), 'notes.md'), 'new notes\n');

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Moved \d+ inbox files? to .*\/reviews\/alpha-2: .*review\.md/);
    expect(await readFile(join(reviews, 'alpha', 'notes.md'), 'utf8')).toBe('earlier notes\n');
    expect(await readFile(join(reviews, 'alpha-2', 'inbox', 'review.md'), 'utf8')).toBe('a review\n');
    expect(await readFile(join(reviews, 'alpha-2', 'notes.md'), 'utf8')).toBe('new notes\n');
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('keeps an untracked file that git hides in its status, in the look and in the removal', async () => {
    await lab.node();
    const notes = join(recordDirOf('alpha'), 'notes.md');
    await writeFile(notes, 'new notes\n');
    const config = await lab.box.git(cloneOf(), ['config', 'status.showUntrackedFiles', 'no']);
    expect(config.code, config.stderr).toBe(0);
    const early = join(copyOf('alpha'), 'early.txt');
    await writeFile(early, 'before the look\n');
    const stopped = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(stopped.code, stopped.stderr).toBe(1);
    expect(stopped.stdout).toMatch(/^\[FAIL\] STUCK: .*early\.txt/m);
    await expectIntact('alpha');
    await rename(early, join(lab.box.root, 'early.txt'));

    const late = join(copyOf('alpha'), 'late.txt');
    await writeBeforeRemoval(late);
    const refused = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(refused.code, refused.stdout).toBe(1);
    expect(refused.stderr).toContain('contains modified or untracked files');
    expect(refused.stderr).not.toContain('force');
    expect(refused.stderr).toContain('dismiss alpha --yes');
    expect(await readFile(late, 'utf8')).toBe('after the look\n');
    expect(await readFile(notes, 'utf8')).toBe('new notes\n');
    expect(existsSync(join(lab.box.node, '.factory', 'reviews', 'alpha'))).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('stops for a commit on no branch, and frees the worker after the named step', async () => {
    await lab.node();
    const detached = await lab.box.git(copyOf('alpha'), ['switch', '-q', '--detach']);
    expect(detached.code, detached.stderr).toBe(0);
    await commitWork('alpha');
    const head = (await lab.box.git(copyOf('alpha'), ['rev-parse', 'HEAD'])).stdout.trim();

    const stopped = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(stopped.code, stopped.stderr).toBe(1);
    expect(stopped.stdout).toContain(`the commit ${head.slice(0, 12)} is on no branch`);
    expect(stopped.stdout).toContain(`branch NAME ${head}`);
    await expectIntact('alpha');

    const named = await lab.box.git(copyOf('alpha'), ['branch', 'kept', head]);
    expect(named.code, named.stderr).toBe(0);
    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, freed.stderr).toBe(0);
    expect(freed.stdout).toContain(`The commit ${head} stays on another branch.`);
    const kept = await lab.box.git(cloneOf(), ['rev-parse', '--verify', 'refs/heads/kept']);
    expect(kept.stdout.trim()).toBe(head);
  }, LIFECYCLE_CASE_MS);

  it('keeps an older commit that only the log of the work copy names, also after a clean-up of the clone', async () => {
    await lab.node();
    const git = async (dir: string, ...args: string[]): Promise<string> => {
      const run = await lab.box.git(dir, args);
      expect(run.code, run.stderr).toBe(0);
      return run.stdout.trim();
    };
    const copy = copyOf('alpha');
    await git(copy, 'switch', '-q', '--detach');
    await commitWork('alpha');
    await commitWork('alpha');
    const older = await git(copy, 'rev-parse', 'HEAD');
    await git(copy, 'switch', '-q', 'worker/alpha');
    // The log of the branch stays in the clone and names this commit, so it needs no other name.
    await commitWork('alpha');
    await git(copy, 'commit', '--amend', '--allow-empty', '-q', '-m', 'a second text');
    const ref = `refs/factory/kept/alpha/${older.slice(0, 12)}`;

    const dry = await lab.factory('dismiss', ['alpha']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`Would keep 1 older commit that no branch holds, as ${ref}.`);
    expect(await git(cloneOf(), 'for-each-ref', 'refs/factory')).toBe('');

    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, freed.stderr).toBe(0);
    expect(freed.stdout).toContain(`Kept 1 older commit that no branch holds, as ${ref}.`);
    await git(cloneOf(), 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    await git(cloneOf(), 'gc', '-q', '--prune=now');
    expect(await git(cloneOf(), 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/factory')).toBe(`${ref} ${older}`);
    expect(await git(cloneOf(), 'cat-file', '-t', `${older}~1`)).toBe('commit');
  }, LIFECYCLE_CASE_MS);

  it('keeps the changes that an open rebase put aside', async () => {
    await lab.node();
    const copy = copyOf('alpha');
    await commitWork('alpha');
    await writeFile(join(copy, 'aside.txt'), 'put aside\n');
    expect((await lab.box.git(copy, ['add', 'aside.txt'])).code).toBe(0);
    const stopped = await lab.box.git(copy, ['rebase', '-q', '--autostash', '--exec', 'false', 'HEAD~1']);
    expect(stopped.code).not.toBe(0);
    expect(existsSync(join(copy, 'aside.txt'))).toBe(false);

    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    const [ref] = /refs\/factory\/kept\/alpha\/[0-9a-f]{12}/.exec(freed.stdout) ?? [];
    const kept = await lab.box.git(cloneOf(), ['show', `${ref}:aside.txt`]);
    expect(kept.stdout).toBe('put aside\n');
  }, LIFECYCLE_CASE_MS);

  it('gives a step for a commit on no branch that works while a rebase is open', async () => {
    await lab.node();
    const copy = copyOf('alpha');
    await commitWork('alpha');
    const amend = 'git commit -q --amend --allow-empty -m changed && false';
    expect((await lab.box.git(copy, ['rebase', '-q', '--exec', amend, 'HEAD~1'])).code).not.toBe(0);

    const stopped = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(stopped.code, stopped.stderr).toBe(1);
    const [, folder = '', head = ''] = /"git -C (\S+) branch NAME ([0-9a-f]{40})"/.exec(stopped.stdout) ?? [];
    const named = await lab.box.git(folder, ['branch', 'kept', head]);
    expect(named.code, named.stderr).toBe(0);

    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    expect((await lab.box.git(cloneOf(), ['rev-parse', '--verify', 'refs/heads/kept'])).stdout.trim()).toBe(head);
  }, LIFECYCLE_CASE_MS);

  it('keeps the commit that only ORIG_HEAD names, in a repo that writes no log', async () => {
    expect((await lab.box.git(lab.box.root, ['config', '--global', 'core.logAllRefUpdates', 'false'])).code).toBe(0);
    await lab.node();
    const copy = copyOf('alpha');
    await commitWork('alpha');
    const lost = (await lab.box.git(copy, ['rev-parse', 'HEAD'])).stdout.trim();
    expect((await lab.box.git(copy, ['reset', '-q', '--hard', 'HEAD~1'])).code).toBe(0);

    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    const ref = `refs/factory/kept/alpha/${lost.slice(0, 12)}`;
    expect(freed.stdout).toContain(`Kept 1 older commit that no branch holds, as ${ref}.`);
    expect((await lab.box.git(cloneOf(), ['rev-parse', '--verify', ref])).stdout.trim()).toBe(lost);
  }, LIFECYCLE_CASE_MS);

  it('keeps the changes that an open merge put aside, in a repo with the reftable format', async (context) => {
    const probe = await lab.box.git(lab.box.root, ['init', '-q', '--ref-format=reftable', 'probe']);
    context.skip(probe.code !== 0, 'this git has no reftable format');
    expect((await lab.box.git(lab.box.root, ['config', '--global', 'init.defaultRefFormat', 'reftable'])).code).toBe(0);
    await lab.node();
    const copy = copyOf('alpha');
    const git = async (...args: string[]): Promise<string> => {
      const run = await lab.box.git(copy, args);
      expect(run.code, run.stderr).toBe(0);
      return run.stdout.trim();
    };
    expect(await git('rev-parse', '--show-ref-format')).toBe('reftable');
    await commitWork('alpha');
    await git('branch', 'side', 'HEAD');
    await git('reset', '-q', '--hard', 'HEAD~1');
    await writeFile(join(copy, 'aside.txt'), 'put aside\n');
    await git('add', 'aside.txt');
    await git('merge', '-q', '--autostash', '--no-ff', '--no-commit', 'side');
    expect(existsSync(join(copy, 'aside.txt'))).toBe(false);

    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    const refs = freed.stdout.match(/refs\/factory\/kept\/alpha\/[0-9a-f]{12}/g) ?? [];
    const kept = await Promise.all(refs.map((ref) => lab.box.git(cloneOf(), ['show', `${ref}:aside.txt`])));
    expect(kept.map((shown) => shown.stdout)).toContain('put aside\n');
  }, LIFECYCLE_CASE_MS);

  it('stops for a separate git repo below tracked files, and frees the worker after the named step', async () => {
    await lab.node();
    const lib = join(copyOf('alpha'), 'lib');
    await mkdir(lib);
    await writeFile(join(lib, 'a.txt'), 'tracked\n');
    expect((await lab.box.git(copyOf('alpha'), ['add', 'lib/a.txt'])).code).toBe(0);
    await commitWork('alpha');
    for (const args of [['init', '-q'], ['add', 'a.txt'], ['commit', '-q', '-m', 'only here']]) {
      expect((await lab.box.git(lib, args)).code).toBe(0);
    }
    expect((await lab.box.git(copyOf('alpha'), ['status', '--porcelain', '--untracked-files=all'])).stdout).toBe('');

    const stopped = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(stopped.code, stopped.stderr).toBe(1);
    expect(stopped.stdout).toMatch(/^\[FAIL\] STUCK: .*lib\/\.git is a separate git repo\./m);
    await expectIntact('alpha');

    await rename(join(lib, '.git'), join(lab.box.root, 'moved.git'));
    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    expect(existsSync(copyOf('alpha'))).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('names a separate git repo in an ignored folder that the removal deletes', async () => {
    await lab.node();
    const copy = copyOf('alpha');
    await writeFile(join(cloneOf(), '.git', 'info', 'exclude'), 'vendor/\nself/\n', { flag: 'a' });
    for (const repo of [join(copy, 'vendor', 'deep', 'lib'), join(copy, 'self')]) {
      await mkdir(repo, { recursive: true });
      expect((await lab.box.git(repo, ['init', '-q'])).code).toBe(0);
    }
    const dry = await lab.factory('dismiss', ['alpha']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('The removal deletes 2 separate git repos in the ignored folders: self, vendor/deep/lib.');
    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    expect(freed.stdout).toContain('The removal deleted 2 separate git repos in the ignored folders: self, vendor/deep/lib.');
    expect(existsSync(copy)).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('names the patches of an open "git am" that the removal deletes', async () => {
    await lab.node();
    const copy = copyOf('alpha');
    await writeFile(join(copy, 'new.txt'), 'new\n');
    expect((await lab.box.git(copy, ['add', 'new.txt'])).code).toBe(0);
    expect((await lab.box.git(copy, ['commit', '-q', '-m', 'add a file'])).code).toBe(0);
    const patches = join(lab.box.root, 'patches');
    expect((await lab.box.git(copy, ['format-patch', '-q', '-1', '-o', patches])).code).toBe(0);
    const [patch = ''] = await readdir(patches);
    // The file is there already, so the patch does not apply, and git changes no file.
    expect((await lab.box.git(copy, ['am', '-q', join(patches, patch)])).code).not.toBe(0);

    const dry = await lab.factory('dismiss', ['alpha']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(/The removal deletes the patches of the open "git am" in \S+\/rebase-apply: 0001\./);
    const freed = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(freed.code, `${freed.stdout}${freed.stderr}`).toBe(0);
    expect(freed.stdout).toMatch(/The removal deleted the patches of the open "git am" in \S+\/rebase-apply: 0001\./);
  }, LIFECYCLE_CASE_MS);

  it('names what is gone and what is left when git cannot delete a folder, and a second run ends the free', async () => {
    await lab.node();
    const copy = copyOf('alpha');
    await writeFile(join(cloneOf(), '.git', 'info', 'exclude'), 'data/\nlocal.env\n', { flag: 'a' });
    await mkdir(join(copy, 'data', 'locked'), { recursive: true });
    await writeFile(join(copy, 'data', 'locked', 'kept.db'), 'kept\n');
    await writeFile(join(copy, 'local.env'), 'local\n');
    await chmod(join(copy, 'data', 'locked'), 0o500);

    const failed = await lab.factory('dismiss', ['alpha', '--yes']);
    await chmod(join(copy, 'data', 'locked'), 0o700);
    expect(failed.code).toBe(1);
    // Git stops at the folder that it cannot delete, and the disk gives the order. So the names must fit what is gone.
    const named = /The removal deleted \d+ ignored files?: (.*?)\. Files in/.exec(failed.stderr)?.[1]?.split(', ') ?? [];
    expect(named).toEqual(['.claude/', 'local.env'].filter((path) => !existsSync(join(copy, path))));
    expect(failed.stderr).toContain('Files in these ignored folders can be gone too: data/.');
    expect(failed.stderr).toMatch(/The files that are left are in .*work-copies\/web\/alpha\./);
    expect(existsSync(recordDirOf('alpha'))).toBe(true);

    const aside = join(lab.box.root, 'aside');
    await rename(copy, aside);
    expect(await readFile(join(aside, 'data', 'locked', 'kept.db'), 'utf8')).toBe('kept\n');
    const again = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(again.code, again.stderr).toBe(0);
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
  }, LIFECYCLE_CASE_MS);

  it('warns about an entry of the stash, frees the worker, and keeps the entry', async () => {
    await lab.node();
    await writeFile(join(copyOf('alpha'), 'saved.txt'), 'in the stash\n');
    const stashed = await lab.box.git(copyOf('alpha'), ['stash', 'push', '-q', '-u', '-m', 'saved']);
    expect(stashed.code, stashed.stderr).toBe(0);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain('stash');
    expect(existsSync(copyOf('alpha'))).toBe(false);
    const stash = await lab.box.git(cloneOf(), ['stash', 'list']);
    expect(stash.stdout).toContain('saved');
  }, LIFECYCLE_CASE_MS);

  it('removes the work copy of the worker, and not the folder that a changed record names', async () => {
    await lab.node();
    const outside = join(lab.box.root, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'keep.txt'), 'mine\n');
    const file = join(recordDirOf('alpha'), 'worker.json');
    const text = await readFile(file, 'utf8');
    const changed = text.replace(/"\/[^"]*\/work-copies\/web\/alpha"/, JSON.stringify(outside));
    expect(changed).not.toBe(text);
    await writeFile(file, changed);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(cloneOf(), '.git'))).toBe(true);
    expect(existsSync(copyOf('alpha'))).toBe(false);
    expect(await lab.livePaneOf('alpha')).toBeUndefined();
  }, LIFECYCLE_CASE_MS);
});

describe.skipIf(!hasTmux)('factory dismiss ends a busy worker, and runs in a session (built binary, separate tmux server)', () => {
  it('ends a worker whose session works, and says so in the dry run', async () => {
    await lab.node();
    expect((await lab.event('alpha', 'UserPromptSubmit')).code).toBe(0);

    const pane = await lab.livePaneOf('alpha');
    expect(pane).toBeDefined();

    const dry = await lab.factory('dismiss', ['alpha']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('now: busy. The dismiss ends it.');
    await expectIntact('alpha');

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(await waitUntilEnded(pane?.pid ?? 0), loadNote()).toBe(true);
    expect(existsSync(copyOf('alpha'))).toBe(false);
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('lists no idle worker while the work item port knows no work item, and changes nothing', async () => {
    await lab.node();
    const before = await lab.workerPanes();

    const result = await lab.factory('dismiss', ['--idle']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('No idle workers.');
    expect(await lab.workerPanes()).toEqual(before);
    await expectIntact('alpha');
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('frees a worker for a caller in a factory session', async () => {
    await lab.node();

    const freed = await lab.factory('dismiss', ['alpha', '--yes'], { FACTORY_SESSION: 'demo' });
    expect(freed.code, freed.stderr).toBe(0);
    expect(existsSync(copyOf('alpha'))).toBe(false);
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('exits 3 and ends nothing when a session of the same name has another home option, so it keeps running', async () => {
    await lab.node();
    const other = join(lab.box.root, 'other-home');
    expect((await lab.tmux(['set-option', '-t', '=demo:', '@factory_home', other])).code).toBe(0);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(3);
    await expectIntact('alpha');
    await expectIntact('beta');
    expect(await lab.hasSession('demo')).toBe(true);
  }, LIFECYCLE_CASE_MS);
});

/** Every entry below a folder with its mode and the digest of each file, so that two lists show each byte that changed. */
const snapshotOf = async (folder: string): Promise<ReadonlyMap<string, string>> => {
  const names = (await readdir(folder, { recursive: true })).sort();
  return new Map(await Promise.all(names.map(async (name): Promise<[string, string]> => {
    const path = join(folder, name);
    const info = await lstat(path);
    const content = info.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : info.isSymbolicLink() ? 'link' : 'folder';
    return [name, `${content} ${(info.mode & 0o777).toString(8)}`];
  })));
};

const SETTINGS_NAME = '.claude/settings.local.json';
const USER_SETTINGS = { statusLine: { type: 'command', command: 'echo user-line' }, idleCompaction: true, model: 'opus' };
const FOLDER_SESSIONS = { gamma: '3c4d5e6f-1a2b-4c3d-8e9f-0a1b2c3d4e5f', delta: '4d5e6f70-2b3c-4d4e-9f01-1b2c3d4e5f60' };

const settingsIn = async (folder: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(folder, SETTINGS_NAME), 'utf8')) as Record<string, unknown>;

/** Writes the settings file of the user into the folder. */
const userSettings = async (folder: string, text = `${JSON.stringify(USER_SETTINGS)}\n`): Promise<void> => {
  await mkdir(join(folder, '.claude'), { recursive: true });
  await writeFile(join(folder, SETTINGS_NAME), text);
};

/** Makes a worker in the folder of the user, and gives its session a start line. */
const folderWorker = async (folder: string, id: keyof typeof FOLDER_SESSIONS = 'gamma'): Promise<void> => {
  const made = await lab.factory('worker', ['new', id, '--in', folder, '--yes']);
  expect(made.code, made.stderr).toBe(0);
  await lab.waitForFile(`launches-${id}`);
  const started = await lab.box.run(['hook', 'SessionStart'], {
    cwd: lab.box.node,
    env: { FACTORY_HOME: lab.box.node, FACTORY_SESSION: id },
    input: JSON.stringify({ session_id: FOLDER_SESSIONS[id], hook_event_name: 'SessionStart', source: 'startup' }),
  });
  expect(started.code, started.stderr).toBe(0);
  expect(await settingsIn(folder)).toMatchObject({ idleCompaction: false });
};

/** Dismisses a worker with a folder, and gives the output. */
const dismissFolderWorker = async (id: string): Promise<string> => {
  const result = await lab.factory('dismiss', [id, '--yes']);
  expect(result.code, result.stderr).toBe(0);
  expect(await lab.livePaneOf(id)).toBeUndefined();
  expect(existsSync(recordDirOf(id))).toBe(false);
  return result.stdout;
};

const settingsBackups = async (): Promise<readonly string[]> =>
  (await readdir(join(lab.box.node, '.factory', 'backups'))).filter((name) => name.includes('claude-settings-worker-'));

describe.skipIf(!hasTmux)('factory dismiss of a worker with a folder leaves the folder as it was (built binary, separate tmux server)', () => {
  it('leaves every byte of a clean linked worktree with an ignored file and a settings file of the user', async () => {
    await lab.node();
    const source = await lab.box.makeProject('mine');
    await writeFile(join(source, '.gitignore'), 'ignored.txt\n.claude/\n');
    const folder = join(await realpath(lab.box.root), 'linked');
    for (const args of [['add', '.gitignore'], ['commit', '-q', '-m', 'first'], ['worktree', 'add', '-q', '-b', 'linked', folder]]) {
      const git = await lab.box.git(source, args);
      expect(git.code, git.stderr).toBe(0);
    }
    await writeFile(join(folder, 'ignored.txt'), 'only here\n');
    await userSettings(folder);
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    const launched = await snapshotOf(folder);

    const dry = await lab.factory('dismiss', ['gamma']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('Would give back your value of statusLine and idleCompaction.');
    expect(await snapshotOf(folder)).toEqual(launched);

    const output = await dismissFolderWorker('gamma');
    expect(output).toContain(`The folder ${folder} and its files stay.`);
    expect(output).toContain(`The settings file ${join(folder, SETTINGS_NAME)} is back as it was.`);
    expect(await snapshotOf(folder)).toEqual(before);
    expect(await settingsBackups()).toEqual([]);
    expect((await lab.box.git(source, ['worktree', 'list'])).stdout).toContain(folder);
    expect((await lab.box.git(folder, ['status', '--porcelain'])).stdout).toBe('');
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('leaves a project clone inside the node with its changes and no settings file as it was, after two workers', async () => {
    await lab.node();
    const folder = await realpath(cloneOf());
    await writeFile(join(folder, 'changed.txt'), 'not committed\n');
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    await folderWorker(folder, 'delta');

    expect(await dismissFolderWorker('gamma')).toContain('No value is given back: the worker delta uses this folder too.');
    expect(await dismissFolderWorker('delta')).toContain(`Removed the settings file ${join(folder, SETTINGS_NAME)}, which factory made.`);
    expect(await snapshotOf(folder)).toEqual(before);
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('writes a settings file with CRLF line ends, no final new line and its own mode back byte for byte', async () => {
    await lab.node();
    const folder = join(await realpath(lab.box.root), 'crlf');
    await userSettings(folder, '{\r\n\t"model": "opus",\r\n\t"s": "\\u00e9"\r\n}');
    await chmod(join(folder, SETTINGS_NAME), 0o660);
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    expect((await lstat(join(folder, SETTINGS_NAME))).mode & 0o777).toBe(0o660);

    await dismissFolderWorker('gamma');
    expect(await snapshotOf(folder)).toEqual(before);
  }, LIFECYCLE_CASE_MS);

  it('ends the worker of a folder with no git repository that became a link, and gives its settings back', async () => {
    await lab.node();
    const root = await realpath(lab.box.root);
    const folder = join(root, 'plain');
    const moved = join(root, 'plain-moved');
    await userSettings(folder);
    await writeFile(join(folder, 'notes.txt'), 'notes\n');
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    await rename(folder, moved);
    await symlink(moved, folder);

    const result = await lab.factory('dismiss', ['gamma', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('is back as it was');
    expect(await snapshotOf(moved)).toEqual(before);
    expect((await lstat(folder)).isSymbolicLink()).toBe(true);
    expect(await lab.livePaneOf('gamma')).toBeUndefined();
    expect(existsSync(recordDirOf('gamma'))).toBe(false);
  }, LIFECYCLE_CASE_MS);
});
