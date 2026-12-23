import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import { withGuards, type Deps, type RunOutput } from '../../src/core/deps.js';
import { changeStateIndex, readStateIndex, stateBlobId } from '../../src/core/git.js';
import { ok } from '../../src/core/result.js';
import type { GuardSource } from '../../src/guards/types.js';
import { commandText, commands, files as fileNames, guardIds, guardValues, maxFileBytes, stateLock } from '../../src/names.js';
import {
  commitBoardChange,
  readBoardFiles,
  type BoardChange,
  type BoardCommitError,
  type BoardTexts,
} from '../../src/state/board-commit.js';
import { installGuard } from '../../src/state/guard.js';
import { layoutOf, stateRel } from '../../src/state/layout.js';
import { exited, withFailingWrites, type FakeDeps, type RunCall } from '../helpers/fake-deps.js';
import { gitHandler, withoutStateWords, type GitFixture } from '../helpers/git-fake.js';
import { HAND_KINDS, HOME, installed, make, OFF_CASES, STATE } from '../helpers/guard-fixture.js';
import { expectPartSaveOutput } from '../helpers/part-save-output.js';

const LAYOUT = layoutOf(HOME);
const BOARD = `${STATE}/board.json`;
const WAITING = `${STATE}/waiting.json`;
const LOCK_FILE = `${LAYOUT.locksDir}/${stateLock.name}${stateLock.lock.suffix}`;
const MESSAGE = 'chore: change the board';
const WAITS = Array.from({ length: stateLock.lock.attempts - 1 }, () => stateLock.lock.waitMs);

const board = (ids: readonly string[], extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ queue: [], items: ids.map((id) => ({ id, ...extra })) }, null, 2)}\n`;

interface Repo {
  readonly unborn?: boolean;
  readonly board?: string | null;
  readonly waiting?: string;
  readonly commitExit?: number;
  readonly landsAnyway?: boolean;
  readonly headFailsAfterCommit?: boolean;
  readonly headMode?: string;
}

/** A state repo with the delete guard on, and with the saved texts in the Git fixture. */
const setup = async (config: Repo = {}, fixture: GitFixture = {}) => {
  const oldBoard = config.board === undefined ? board(['B-1', 'B-2']) : config.board;
  const initial = {
    ...(oldBoard === null ? {} : { 'board.json': oldBoard }),
    ...(config.waiting === undefined ? {} : { 'waiting.json': config.waiting }),
  };
  const { handler, log } = gitHandler({ repos: { [STATE]: {} }, ignored: { [STATE]: [] }, ...fixture,
    saves: { [STATE]: config.unborn ? {} : { files: initial } } });
  const seen: string[] = [];
  let attempted = false;
  const answer = (call: RunCall): CliResult<RunOutput> => {
    const command = withoutStateWords(call.args).slice(2).join(' ');
    if (attempted && config.headFailsAfterCommit && command === 'rev-parse -q --verify HEAD') return failure('cannot run git: ENOENT');
    if (command.startsWith('update-ref ')) {
      attempted = true;
      seen.push(command);
      if (config.commitExit !== undefined) {
        if (config.landsAnyway) handler(call);
        return exited(config.commitExit, '', 'fatal: failed');
      }
    }
    const result = handler(call);
    if (command.startsWith('update-index ') && call.stateRepo?.indexFile === undefined) seen.push(`index ${call.input}`);
    if (config.headMode !== undefined && command.includes('ls-tree ') && result.ok) {
      return exited(result.value.exitCode, result.value.stdout.replace('100644 blob', `${config.headMode} blob`));
    }
    return result;
  };
  const { deps } = make({ answer });
  expect((await installGuard(deps, STATE, STATE)).ok).toBe(true);
  for (const [path, text] of Object.entries(initial)) deps.seed(join(STATE, path), text);
  return { deps, seen, saved: () => log.saves(STATE) };
};

const writesOf = (seen: readonly string[]): string[] => seen.filter((command) => /^(index|update-ref) /.test(command));

/** A change that returns the given texts and records the texts that it got. */
const changing = (
  result: CliResult<BoardTexts>,
): { readonly change: BoardChange['change']; readonly got: BoardTexts[] } => {
  const got: BoardTexts[] = [];
  return {
    got,
    change: async (texts) => {
      got.push(texts);
      return result;
    },
  };
};

const texts = (entries: Readonly<Record<string, string | null>>): BoardTexts => new Map(Object.entries(entries));

const request = (overrides: Partial<BoardChange> & Pick<BoardChange, 'change'>): BoardChange => ({
  touched: ['board.json'],
  command: commands.start,
  message: MESSAGE,
  ...overrides,
});

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('the call worked');
  return result.error;
};

const stateFiles = (deps: FakeDeps): Map<string, string> =>
  new Map([...deps.files].filter(([path]) => path.startsWith(`${STATE}/`) && !path.startsWith(`${STATE}/.git/`)));

describe('the board commit helper: a change that passes', () => {
  it('writes the new text and makes exactly one commit of the files that changed', async () => {
    const { deps, seen, saved } = await setup({ waiting: '{"rows":[]}\n' });
    const next = board(['B-1', 'B-2', 'B-3']);
    const { change } = changing(ok(texts({ 'board.json': next })));
    const result = await commitBoardChange(deps, LAYOUT, request({ touched: ['board.json', 'waiting.json'], change }));
    expect(result).toEqual({ ok: true, value: { committed: true } });
    expect(deps.files.get(BOARD)).toBe(next);
    expect(deps.files.get(WAITING)).toBe('{"rows":[]}\n');
    const writes = writesOf(seen);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain(`update-ref -m ${MESSAGE} HEAD`);
    const final = saved();
    expect(final?.landedPaths).toEqual([['board.json']]);
    expect(final?.commits.get(final.head ?? '')?.get('board.json')).toBe(next);
  });

  it('gives the change the text of each touched file as it is now, and null for a file that is not there', async () => {
    const { deps } = await setup();
    const { change, got } = changing(ok(texts({})));
    await commitBoardChange(deps, LAYOUT, request({ touched: ['board.json', 'waiting.json'], change }));
    expect(got).toEqual([texts({ 'board.json': board(['B-1', 'B-2']), 'waiting.json': null })]);
  });

  it('passes a change that closes an item, because the item keeps its id', async () => {
    const { deps } = await setup();
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2'], { status: 'closed' }) })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
  });

  it('adds the first board to a repo that has no commit', async () => {
    const { deps, seen } = await setup({ unborn: true, board: null });
    const next = board(['B-1']);
    const { change } = changing(ok(texts({ 'board.json': next })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
    expect(deps.files.get(BOARD)).toBe(next);
    expect(writesOf(seen)).toHaveLength(2);
  });

  it('adds a board to a last commit that has none', async () => {
    const { deps } = await setup({ board: null });
    const { change } = changing(ok(texts({ 'board.json': board(['B-1']) })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
  });

  it('makes no commit and no write when the change leaves every file as it was', async () => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2']) })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: false } });
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
  });

  it('removes a file that the change gives as null, with the removal in the commit', async () => {
    const { deps, saved } = await setup({ waiting: '{"rows":[]}\n' });
    const { change } = changing(ok(texts({ 'waiting.json': null })));
    const result = await commitBoardChange(deps, LAYOUT, request({ touched: ['waiting.json'], change }));
    expect(result).toEqual({ ok: true, value: { committed: true } });
    expect(deps.files.has(WAITING)).toBe(false);
    const final = saved();
    expect(final?.landedPaths).toEqual([['waiting.json']]);
    expect(final?.commits.get(final.head ?? '')?.has('waiting.json')).toBe(false);
  });

  it('lets the lock go after the commit', async () => {
    const { deps } = await setup();
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']) })));
    await commitBoardChange(deps, LAYOUT, request({ change }));
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });
});

describe('the board commit helper: a change that loses an item id', () => {
  it('refuses with exit 4 and a remedy that names the command, names the id, and writes nothing', async () => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(ok(texts({ 'board.json': board(['B-1']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toBe('this change removes the item id B-2 from board.json');
    expect(error.hint).toBe('Mark the item closed, never remove it, then run "factory start" again.');
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('commits the change while the delete guard of the node is off, and stops it while the guard is on for another home', async () => {
    const offFor = (home: string): GuardSource => ({ read: async () => ({ home, values: { [guardIds.deleteGuard]: guardValues.off }, state: null }) });
    const { change } = changing(ok(texts({ 'board.json': board(['B-1']) })));
    const off = await setup();
    expect(await commitBoardChange(withGuards(off.deps, offFor(HOME)), LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
    const other = await setup();
    expect(exitCodeOf[errorOf(await commitBoardChange(withGuards(other.deps, offFor('/h/other')), LAYOUT, request({ change }))).kind]).toBe(4);
  });

  it('names every lost id', async () => {
    const { deps } = await setup();
    const { change } = changing(ok(texts({ 'board.json': board([]) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).toBe('this change removes the item ids B-1, B-2 from board.json');
  });

  it('shows an id with a control character as an escape', async () => {
    const odd = 'B-\u001b[31m9';
    const { deps } = await setup({ board: board(['B-1', odd]) });
    const { change } = changing(ok(texts({ 'board.json': board(['B-1']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).not.toContain('\u001b');
    expect(error.message).toContain('B-');
  });

  it('refuses a change that removes board.json, and writes nothing', async () => {
    const { deps, seen } = await setup();
    const { change } = changing(ok(texts({ 'board.json': null })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).toContain('the file is removed');
    expect(deps.files.get(BOARD)).toBe(board(['B-1', 'B-2']));
    expect(writesOf(seen)).toEqual([]);
  });

  it('refuses a new board text that is not a board, with exit 1 and a remedy that names the command, and writes nothing', async () => {
    const { deps, seen } = await setup();
    const { change } = changing(ok(texts({ 'board.json': '{"items": [' })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('cannot commit board.json: the text is not valid JSON');
    expect(error.hint).toBe('Fix the change, then run "factory start" again.');
    expect(deps.files.get(BOARD)).toBe(board(['B-1', 'B-2']));
    expect(writesOf(seen)).toEqual([]);
  });

  it('refuses a board at the last commit that cannot be read, with exit 1 and a remedy, and writes nothing', async () => {
    const { deps, seen } = await setup({ board: 'not json\n' });
    const { change } = changing(ok(texts({ 'board.json': board(['B-1']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('cannot read board.json of the last commit: the text is not valid JSON');
    expect(error.hint).toContain('git -C .factory restore --source=<commit> --staged --worktree -- board.json');
    expect(error.hint).not.toContain('--no-verify');
    expect(error.hint).toContain('"factory start"');
    expect(deps.files.get(BOARD)).toBe('not json\n');
    expect(writesOf(seen)).toEqual([]);
  });

  it('refuses a board at the last commit that is not a plain file, and writes nothing', async () => {
    const { deps, seen } = await setup({ headMode: '120000' });
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).toBe('cannot read board.json of the last commit: it is not a plain file');
    expect(writesOf(seen)).toEqual([]);
  });

  it('does not check the ids of a change that leaves board.json alone', async () => {
    const { deps } = await setup({ board: 'not json\n' });
    deps.seed(WAITING, '{"rows":[]}\n');
    const { change } = changing(ok(texts({ 'waiting.json': '{"rows":[1]}\n' })));
    const result = await commitBoardChange(deps, LAYOUT, request({ touched: ['waiting.json'], change }));
    expect(result).toEqual({ ok: true, value: { committed: true } });
  });
});

describe('the board commit helper: a change that stops before any write', () => {
  it('passes the failure of the change on, and writes nothing', async () => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(failure('the request changed'));
    expect(errorOf(await commitBoardChange(deps, LAYOUT, request({ change }))).message).toBe('the request changed');
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('refuses a change that names a file outside the touched list, and writes nothing', async () => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(ok(texts({ 'other.json': '{}\n' })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).toContain('"other.json"');
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
  });

  it.each([
    ['no file', []],
    ['an empty path', ['']],
    ['a path above the state folder', ['../x']],
    ['a path inside the git folder', ['.git/config']],
    ['a path inside the git folder in capital letters, for a disk that ignores case', ['.GIT/config']],
    ['a path inside the git folder in mixed case', ['.Git/x']],
    ['a path with a git folder as a later part', ['a/.GIT/config']],
    ['an absolute path', ['/etc/passwd']],
    ['a path with an empty part', ['a//b']],
    ['a path with a dot part', ['./board.json']],
    ['a path that goes up and down', ['a/../board.json']],
  ])('refuses %s, runs no change and no git command', async (_name, touched) => {
    const { deps, seen } = await setup();
    const { change, got } = changing(ok(texts({})));
    const result = await commitBoardChange(deps, LAYOUT, request({ touched, change }));
    expect(result.ok).toBe(false);
    expect(got).toEqual([]);
    expect(seen).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('stops when the owner has a change in a touched file, before the change runs', async () => {
    const { deps, seen } = await setup({}, { status: { [STATE]: ' M board.json\0' } });
    const { change, got } = changing(ok(texts({})));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).toContain('board.json');
    expect(got).toEqual([]);
    expect(writesOf(seen)).toEqual([]);
  });

  it('stops with exit 4 and a remedy when a touched file is a link, before the change runs', async () => {
    const { deps } = await setup();
    const linked = { ...deps, fs: { ...deps.fs, lstat: async (path: string) => (path === BOARD ? ok('link' as const) : deps.fs.lstat(path)) } };
    const { change, got } = changing(ok(texts({})));
    const error = errorOf(await commitBoardChange(linked, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('board.json is a link');
    expect(error.hint).toContain('Replace the link');
    expect(got).toEqual([]);
  });
});

describe('the board commit helper: a guard that is off', () => {
  it.each(OFF_CASES)('refuses with exit 4 and the remedy for %s, and writes nothing', async (_name, kind, mutate) => {
    const made = await installed();
    made.deps.seed(BOARD, board(['B-1']));
    const before = stateFiles(made.deps);
    const changed = await mutate(made);
    const { change, got } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2']) })));
    const error = errorOf(await commitBoardChange(changed, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('the delete guard');
    // The install repairs most cases. The cases that it refuses name a step by hand, and not the command that stops at them.
    if (HAND_KINDS.has(kind)) expect(error.hint).not.toContain('factory upgrade');
    else expect(error.hint).toBe('Run "factory upgrade".');
    expect(got).toEqual([]);
    expect(stateFiles(made.deps)).toEqual(before);
    expect(made.gitCommands().filter((command) => /^update-(index|ref) /.test(command))).toEqual([]);
    expect(made.deps.files.has(LOCK_FILE)).toBe(false);
  });
});

describe('the board commit helper: a write or a commit that fails', () => {
  it('puts the files back, clears the staged files and removes a file that was new, when the commit fails', async () => {
    const { deps, seen } = await setup({ commitExit: 1 });
    const oldBoard = board(['B-1', 'B-2']);
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']), 'waiting.json': '{"rows":[]}\n' })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ touched: ['board.json', 'waiting.json'], change })));
    expect(error.message).toContain('cannot advance the state commit');
    expect(deps.files.get(BOARD)).toBe(oldBoard);
    expect(deps.files.has(WAITING)).toBe(false);
    expect(writesOf(seen).at(-1)).toMatch(/index 0 [\da-f]+\twaiting.json\0.*\tboard.json\0/);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('puts the file back as it was when the commit fails for a file that the change removed', async () => {
    const { deps } = await setup({ commitExit: 1, waiting: '{"rows":[1]}\n' });
    const { change } = changing(ok(texts({ 'waiting.json': null })));
    await commitBoardChange(deps, LAYOUT, request({ touched: ['waiting.json'], change }));
    expect(deps.files.get(WAITING)).toBe('{"rows":[1]}\n');
  });

  it('keeps the files, and says why, when it cannot read the last commit after a failed commit', async () => {
    const { deps, seen } = await setup({ commitExit: 1, headFailsAfterCommit: true });
    const next = board(['B-1', 'B-2', 'B-3']);
    const { change } = changing(ok(texts({ 'board.json': next })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(error.message).toContain('The last commit cannot be read');
    expect(deps.files.get(BOARD)).toBe(next);
    expect(writesOf(seen)).toHaveLength(2);
  });

  it('puts back the files that it wrote when a later write fails, and makes no commit', async () => {
    const { deps, seen } = await setup();
    const oldBoard = board(['B-1', 'B-2']);
    const failing = withFailingWrites(deps, (path) => path === WAITING);
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']), 'waiting.json': '{"rows":[]}\n' })));
    const error = errorOf(await commitBoardChange(failing, LAYOUT, request({ touched: ['board.json', 'waiting.json'], change })));
    expect(error.message).toContain('disk full');
    expect(deps.files.get(BOARD)).toBe(oldBoard);
    expect(deps.files.has(WAITING)).toBe(false);
    expect(writesOf(seen)).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });
});

/** The error of a call that must fail, with the typed field of the helper. */
const failureOf = async (deps: Deps, change: BoardChange): Promise<BoardCommitError> => {
  const result = await commitBoardChange(deps, LAYOUT, change);
  if (result.ok) throw new Error('the call worked');
  return result.error;
};

describe('the board commit helper: the beforeWrite step', () => {
  const NEXT = board(['B-1', 'B-2', 'B-3']);
  const adding = (): ReturnType<typeof changing> => changing(ok(texts({ 'board.json': NEXT })));

  /** A step that records what it sees and ends with the given result. */
  const stepping = (deps: FakeDeps, seen: readonly string[], result: CliResult<void> = ok(undefined)) => {
    const calls: { updates: BoardTexts; boardText: string | undefined; gitWrites: string[]; locked: boolean }[] = [];
    const beforeWrite: NonNullable<BoardChange['beforeWrite']> = async (updates) => {
      calls.push({ updates, boardText: deps.files.get(BOARD), gitWrites: writesOf(seen), locked: deps.files.has(LOCK_FILE) });
      return result;
    };
    return { calls, beforeWrite };
  };

  it('runs once, under the lock, with the files that change, before the first file write', async () => {
    const { deps, seen } = await setup();
    const { change } = adding();
    const { calls, beforeWrite } = stepping(deps, seen);
    const result = await commitBoardChange(deps, LAYOUT, request({ change, beforeWrite }));
    expect(result).toEqual({ ok: true, value: { committed: true } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.updates).toEqual(texts({ 'board.json': NEXT }));
    expect(calls[0]?.boardText).toBe(board(['B-1', 'B-2']));
    expect(calls[0]?.gitWrites).toEqual([]);
    expect(calls[0]?.locked).toBe(true);
    expect(deps.files.get(BOARD)).toBe(NEXT);
  });

  it('gives the step only the files that really change', async () => {
    const { deps, seen } = await setup();
    deps.seed(WAITING, '{"rows":[]}\n');
    const { calls, beforeWrite } = stepping(deps, seen);
    const same = changing(ok(texts({ 'board.json': NEXT, 'waiting.json': '{"rows":[]}\n' })));
    await commitBoardChange(deps, LAYOUT, request({ touched: ['board.json', 'waiting.json'], change: same.change, beforeWrite }));
    expect([...(calls[0]?.updates.keys() ?? [])]).toEqual(['board.json']);
  });

  it('does not run when the change leaves every file as it was', async () => {
    const { deps, seen } = await setup();
    const { calls, beforeWrite } = stepping(deps, seen);
    const { change } = changing(ok(texts({})));
    expect(await commitBoardChange(deps, LAYOUT, request({ change, beforeWrite }))).toEqual({ ok: true, value: { committed: false } });
    expect(calls).toEqual([]);
  });

  it('does not run when the change fails', async () => {
    const { deps, seen } = await setup();
    const { calls, beforeWrite } = stepping(deps, seen);
    const { change } = changing(failure('the request changed'));
    expect((await failureOf(deps, request({ change, beforeWrite }))).message).toBe('the request changed');
    expect(calls).toEqual([]);
  });

  it('does not run when a new text is over the cap', async () => {
    const { deps, seen } = await setup();
    const { calls, beforeWrite } = stepping(deps, seen);
    const { change } = changing(ok(texts({ 'waiting.json': OVER })));
    const error = await failureOf(deps, request({ touched: ['waiting.json'], change, beforeWrite }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(calls).toEqual([]);
  });

  it('does not run when the change loses an item id', async () => {
    const { deps, seen } = await setup();
    const { calls, beforeWrite } = stepping(deps, seen);
    const { change } = changing(ok(texts({ 'board.json': board(['B-1']) })));
    const error = await failureOf(deps, request({ change, beforeWrite }));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(calls).toEqual([]);
  });

  it('stops on a failed step with its error, writes nothing, and lets the lock go', async () => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { calls, beforeWrite } = stepping(deps, seen, failure('the owner store is full', 'Free the store.'));
    const { change } = adding();
    const error = await failureOf(deps, request({ change, beforeWrite }));
    expect(error.message).toBe('the owner store is full');
    expect(error.hint).toBe('Free the store.');
    expect(calls).toHaveLength(1);
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
    expect(error.commitOutcome).toBeUndefined();
  });

  it('leaves a change with no step as it was', async () => {
    const { deps } = await setup();
    const { change } = adding();
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
  });
});

describe('the board commit helper: the typed outcome after the first file write', () => {
  const NEXT = board(['B-1', 'B-2', 'B-3']);
  const adding = (): ReturnType<typeof changing> => changing(ok(texts({ 'board.json': NEXT })));

  it('says restored when the commit fails and every file is put back', async () => {
    const { deps } = await setup({ commitExit: 1 });
    const { change } = adding();
    const error = await failureOf(deps, request({ change }));
    expect(error.commitOutcome).toBe('restored');
    expect(deps.files.get(BOARD)).toBe(board(['B-1', 'B-2']));
  });

  it('says restored when a later write fails and every written file is put back', async () => {
    const { deps } = await setup();
    const failing = withFailingWrites(deps, (path) => path === WAITING);
    const { change } = changing(ok(texts({ 'board.json': NEXT, 'waiting.json': '{"rows":[]}\n' })));
    const error = await failureOf(failing, request({ touched: ['board.json', 'waiting.json'], change }));
    expect(error.message).toBe(`cannot write ${WAITING}: disk full. The files are as they were.`);
    expect(error.hint).toBe('Run "factory start" again.');
    expect(error.commitOutcome).toBe('restored');
  });

  it('says restored when the first write itself fails', async () => {
    const { deps } = await setup();
    const failing = withFailingWrites(deps, (path) => path === BOARD);
    const { change } = adding();
    expect((await failureOf(failing, request({ change }))).commitOutcome).toBe('restored');
  });

  it('says part when a file cannot be put back, and the message keeps the reason', async () => {
    const { deps } = await setup({ commitExit: 1 });
    // The first write of the board is the new text, the second is the put back.
    const failing = withFailingWrites(deps, (path, attempt) => path === BOARD && attempt === 2);
    const { change } = adding();
    const error = await failureOf(failing, request({ change }));
    expect(error.commitOutcome).toBe('part');
    expect(error.message).toContain('disk full');
    expectPartSaveOutput(`${error.message}\n${error.hint}`);
  });

  it('says stays when the head cannot be read after a git error, and puts nothing back', async () => {
    const { deps } = await setup({ commitExit: 1, headFailsAfterCommit: true });
    const { change } = adding();
    const error = await failureOf(deps, request({ change }));
    expect(error.commitOutcome).toBe('stays');
    expect(deps.files.get(BOARD)).toBe(NEXT);
  });

  it('gives no outcome to a failure that comes before the first file write', async () => {
    const { deps } = await setup();
    const sized = changing(ok(texts({ 'waiting.json': OVER })));
    expect((await failureOf(deps, request({ touched: ['waiting.json'], change: sized.change }))).commitOutcome).toBeUndefined();
    const lost = changing(ok(texts({ 'board.json': board(['B-1']) })));
    expect((await failureOf(deps, request({ change: lost.change }))).commitOutcome).toBeUndefined();
    const failed = changing(failure('the request changed'));
    expect((await failureOf(deps, request({ change: failed.change }))).commitOutcome).toBeUndefined();
  });

  it('reports the branch failure and confirms that the files are back', async () => {
    const { deps } = await setup({ commitExit: 1 });
    const { change } = adding();
    expect((await failureOf(deps, request({ change }))).message).toMatch(/cannot advance the state commit.*The files are as they were/);
  });
});

describe('the board commit helper: the state lock', () => {
  it('waits for the lock of another writer, then stops with exit 1 and the lock path, and writes nothing', async () => {
    const { deps, seen } = await setup();
    deps.seed(LOCK_FILE, '1\n');
    const before = stateFiles(deps);
    const slept = deps.sleeps.length;
    const { change, got } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(LOCK_FILE);
    expect(deps.sleeps.slice(slept)).toEqual(WAITS);
    expect(got).toEqual([]);
    expect(stateFiles(deps)).toEqual(before);
    expect(seen).toEqual([]);
  });

  it('takes the lock once: it holds it while the change runs and while the commit runs, and takes it for nothing else', async () => {
    const { deps } = await setup();
    const held: string[] = [];
    const watching: FakeDeps = {
      ...deps,
      run: async (command, args, options) => {
        if (args.includes('update-ref')) held.push(`commit:${deps.files.has(LOCK_FILE)}`);
        return deps.run(command, args, options);
      },
    };
    const slept = deps.sleeps.length;
    const result = await commitBoardChange(
      watching,
      LAYOUT,
      request({
        change: async () => {
          held.push(`change:${deps.files.has(LOCK_FILE)}`);
          return ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']) }));
        },
      }),
    );
    expect(result).toEqual({ ok: true, value: { committed: true } });
    expect(held).toEqual(['change:true', 'commit:true']);
    expect(deps.sleeps.length).toBe(slept);
  });
});

/** A board text with a pad key, so that a test can set the size of the text. An item has a status when `status` is given. */
const boardWithPad = (ids: readonly string[], pad: string, status?: string): string =>
  `${JSON.stringify({ queue: [], items: ids.map((id) => (status === undefined ? { id } : { id, status })), pad }, null, 2)}\n`;

/** A board text of exactly `bytes` bytes. The pad is plain ASCII. */
const boardOfSize = (bytes: number, ids: readonly string[] = ['B-1', 'B-2']): string =>
  boardWithPad(ids, 'x'.repeat(bytes - Buffer.byteLength(boardWithPad(ids, ''), 'utf8')));

const OVER = 'x'.repeat(maxFileBytes + 1);

describe('the board commit helper: the size of the new text', () => {
  it.each([
    ['the board', fileNames.board],
    ['the waiting file', fileNames.waiting],
    ['the decision log', fileNames.decisionLog],
  ])('refuses %s over the cap with exit 1, names the file and the cap, and changes no file and no commit', async (_name, file) => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(ok(texts({ [file]: OVER })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ touched: [file], change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(file);
    expect(error.message).toContain(String(maxFileBytes));
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('writes no file at all when one of two changed files is over the cap', async () => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']), 'waiting.json': OVER })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ touched: ['board.json', 'waiting.json'], change })));
    expect(error.message).toContain('waiting.json');
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
  });

  it('stops on the size before the lost-id check, so a board over the cap that drops an id exits 1', async () => {
    const { deps } = await setup();
    const { change } = changing(ok(texts({ 'board.json': boardOfSize(maxFileBytes + 1, ['B-1']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(String(maxFileBytes));
  });

  it('counts bytes and not characters', async () => {
    const { deps } = await setup();
    const wide = 'é'.repeat(maxFileBytes / 2 + 1);
    expect(wide.length).toBeLessThan(maxFileBytes);
    const { change } = changing(ok(texts({ 'waiting.json': wide })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ touched: ['waiting.json'], change })));
    expect(error.message).toContain(String(maxFileBytes));
  });
});

describe('the board commit helper: a new text over the cap gives the cap and a remedy that names a command', () => {
  const RECORD = join(stateRel.profileDecisions, '2030-01-02-d-1.md');
  it.each([
    ['the waiting text', fileNames.waiting],
    ['the decision log text', fileNames.decisionLog],
    ['the profile log text', stateRel.profileLog],
    ['the profile record text', RECORD],
  ])('refuses %s over the cap with exit 1, the file name, the cap and a remedy, and writes nothing', async (_name, file) => {
    const { deps, seen } = await setup();
    const before = stateFiles(deps);
    const { change } = changing(ok(texts({ [file]: OVER })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ touched: [file], change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(file);
    expect(error.message).toContain(String(maxFileBytes));
    expect(error.hint).toContain(`"${commandText(commands.doctor)}"`);
    expect(error.hint).not.toContain('\n');
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
  });
});

describe('the board commit helper: the size check reads the new text', () => {
  it('accepts a board of exactly the cap', async () => {
    const { deps } = await setup();
    const next = boardOfSize(maxFileBytes);
    const { change } = changing(ok(texts({ 'board.json': next })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
    expect(deps.files.get(BOARD)).toBe(next);
  });

  it('closes an item on a board just under the cap, because the new text is still within the cap', async () => {
    const before = boardOfSize(maxFileBytes - 100);
    const { deps } = await setup({ board: before });
    const pad = 'x'.repeat(maxFileBytes - 100 - Buffer.byteLength(boardWithPad(['B-1', 'B-2'], ''), 'utf8'));
    const closed = boardWithPad(['B-1', 'B-2'], pad, 'closed');
    expect(Buffer.byteLength(closed, 'utf8')).toBeGreaterThan(Buffer.byteLength(before, 'utf8'));
    expect(Buffer.byteLength(closed, 'utf8')).toBeLessThanOrEqual(maxFileBytes);
    const { change } = changing(ok(texts({ 'board.json': closed })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: true } });
    expect(deps.files.get(BOARD)).toBe(closed);
  });

  it('leaves a board of exactly the cap alone when the change keeps it, with no commit', async () => {
    const full = boardOfSize(maxFileBytes);
    const { deps, seen } = await setup({ board: full });
    const { change } = changing(ok(texts({ 'board.json': full })));
    expect(await commitBoardChange(deps, LAYOUT, request({ change }))).toEqual({ ok: true, value: { committed: false } });
    expect(writesOf(seen)).toEqual([]);
  });
});

describe('the board commit helper: a file that is not UTF-8', () => {
  it('stops with exit 1 and names the file, before the change runs, and writes nothing', async () => {
    const { deps, seen } = await setup();
    deps.invalidUtf8.add(BOARD);
    const before = stateFiles(deps);
    const { change, got } = changing(ok(texts({ 'board.json': board(['B-1', 'B-2', 'B-3']) })));
    const error = errorOf(await commitBoardChange(deps, LAYOUT, request({ change })));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(BOARD);
    expect(got).toEqual([]);
    expect(stateFiles(deps)).toEqual(before);
    expect(writesOf(seen)).toEqual([]);
  });
});

describe('the board commit helper: the read with no lock', () => {
  it('gives the text of each file, and null for a file that is not there', async () => {
    const { deps } = await setup();
    const read = await readBoardFiles(deps, LAYOUT, ['board.json', 'waiting.json']);
    expect(read).toEqual({ ok: true, value: texts({ 'board.json': board(['B-1', 'B-2']), 'waiting.json': null }) });
  });

  it('reads while another process holds the state lock, does not wait, and leaves the lock file as it is', async () => {
    const { deps } = await setup();
    deps.seed(LOCK_FILE, '1\n');
    const slept = deps.sleeps.length;
    const read = await readBoardFiles(deps, LAYOUT, ['board.json']);
    expect(read).toEqual({ ok: true, value: texts({ 'board.json': board(['B-1', 'B-2']) }) });
    expect(deps.sleeps.length).toBe(slept);
    expect(deps.files.get(LOCK_FILE)).toBe('1\n');
  });

  it('fails with exit 1 and names the file when the text is not UTF-8', async () => {
    const { deps } = await setup();
    deps.invalidUtf8.add(BOARD);
    const error = errorOf(await readBoardFiles(deps, LAYOUT, ['board.json']));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(BOARD);
  });

  it('fails with exit 4 and a remedy, and names the file, when the file is a link', async () => {
    const { deps } = await setup();
    const linked = { ...deps, fs: { ...deps.fs, lstat: async (path: string) => (path === BOARD ? ok('link' as const) : deps.fs.lstat(path)) } };
    const error = errorOf(await readBoardFiles(linked, LAYOUT, ['board.json']));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('board.json is a link');
    expect(error.hint).toContain('Replace the link');
  });

  it('reads no file for a path that is not a plain path below the state folder', async () => {
    const { deps, seen } = await setup();
    const result = await readBoardFiles(deps, LAYOUT, ['../x']);
    expect(result.ok).toBe(false);
    expect(seen).toEqual([]);
  });
});

const PAGE_REL = 'knowledge/decisions/2030/01/example.md';
const PAGE = `${STATE}/${PAGE_REL}`;
const PAGE_TEXT = '# A decision\n';
const BOARD_BEFORE = board(['B-1', 'B-2']);
const BOARD_AFTER = board(['B-1', 'B-2', 'B-3']);
const WITH_PAGE = 'The decision page was not saved.';

const pageRequest = (deps: FakeDeps, steps: string[], extra: Partial<BoardChange> = {}): BoardChange => request({
  change: async () => ok(texts({ 'board.json': BOARD_AFTER })),
  preparePage: async (before: BoardTexts) => {
    steps.push(`event:${deps.files.has(LOCK_FILE)}:${before.get('board.json') === BOARD_BEFORE}`);
    return ok({ path: PAGE_REL, expected: null, text: PAGE_TEXT, index: '# Decision log\n', afterCommit: async () => {
      steps.push(`remove:${deps.files.has(LOCK_FILE)}`);
    } });
  },
  beforeWrite: async () => {
    steps.push(`proof:${deps.files.has(LOCK_FILE)}:${deps.files.get(BOARD) === BOARD_BEFORE}`);
    return ok(undefined);
  },
  ...extra,
});

describe('the board commit helper: a decision page', () => {
  it('keeps the event before the proof and removes it after the commit of all texts', async () => {
    const { deps, saved } = await setup();
    const steps: string[] = [];
    const result = await commitBoardChange(deps, LAYOUT, pageRequest(deps, steps));
    expect(result, deps.warned.join('\n')).toEqual({ ok: true, value: { committed: true, pageCommitted: true } });
    expect(saved()?.landedPaths).toEqual([['board.json', PAGE_REL, 'knowledge/decisions/index.md']]);
    const state = saved();
    expect(state?.commits.get(state.head ?? '')?.get(PAGE_REL)).toBe(PAGE_TEXT);
    expect(state?.commits.get(state.head ?? '')?.get('knowledge/decisions/index.md')).toBe('# Decision log\n');
    expect(steps).toEqual(['event:true:true', 'proof:true:true', 'remove:true']);
  });

  it('saves the board and page with the Git guard off and leaves another staged file out of the commit', async () => {
    const { deps, saved } = await setup({}, { status: { [STATE]: 'A  other.md\0' } });
    const off: GuardSource = { read: async () => ({ home: HOME, values: { [guardIds.gitSafety]: guardValues.off }, state: null }) };
    const blob = await stateBlobId(deps, STATE, 'Staged text\n', true);
    if (!blob.ok) throw new Error(blob.error.message);
    const staged = new Map([['other.md', { mode: '100644', id: blob.value }]]);
    expect(await changeStateIndex(deps, STATE, staged, blob.value)).toEqual(ok('changed'));

    const result = await commitBoardChange(withGuards(deps, off), LAYOUT, pageRequest(deps, []));
    expect(result).toEqual(ok({ committed: true, pageCommitted: true }));
    expect(saved()?.landedPaths).toEqual([['board.json', PAGE_REL, 'knowledge/decisions/index.md']]);
    expect(await readStateIndex(deps, STATE, ['other.md'])).toEqual(ok(staged));
  });

  it.each(['ignored path', 'link', 'folder', 'size', 'hand edit', 'path outside the page folder'])(
    'omits the page after a fault before proof: %s', async (fault) => {
      const { deps, saved } = await setup({}, fault === 'ignored path' ? { ignored: { [STATE]: [PAGE_REL] } } : {});
      const steps: string[] = [];
      if (fault === 'hand edit') deps.seed(PAGE, '# An edit\n');
      if (fault === 'folder') await deps.fs.mkdir(PAGE);
      const original = pageRequest(deps, steps);
      const watched = fault === 'link' ? { ...deps, fs: { ...deps.fs,
        lstat: (path: string) => path === `${STATE}/knowledge` ? Promise.resolve(ok('link' as const)) : deps.fs.lstat(path),
      } } : deps;
      const result = await commitBoardChange(watched, LAYOUT, { ...original, preparePage: async () => {
        const page = await original.preparePage?.(texts({ 'board.json': BOARD_BEFORE }), texts({}), async () => ok(undefined));
        if (page?.ok !== true || page.value === null) return failure('no page in the test');
        return ok({ ...page.value, path: fault === 'path outside the page folder' ? 'other.md' : PAGE_REL,
          text: fault === 'size' ? OVER : PAGE_TEXT });
      } });
      expect(result).toEqual({ ok: true, value: { committed: true, pageCommitted: false } });
      expect(saved()?.landedPaths).toEqual([['board.json']]);
      expect(steps).toEqual(['event:true:true', 'proof:true:true']);
      expect(deps.warned[0]).toContain(WITH_PAGE);
      if (fault === 'hand edit') expect(deps.files.get(PAGE)).toBe('# An edit\n');
    },
  );

  it('tries again without the page under the same lock and does not call the proof again', async () => {
    const { deps, saved } = await setup();
    const steps: string[] = [];
    const watched = withFailingWrites(deps, (path) => {
      if (path === BOARD || path === PAGE) steps.push(`${path === BOARD ? 'board' : 'page'}:${deps.files.get(LOCK_FILE)}`);
      return path === PAGE;
    });
    const result = await commitBoardChange(watched, LAYOUT, pageRequest(deps, steps));
    expect(result).toEqual({ ok: true, value: { committed: true, pageCommitted: false } });
    expect(steps.slice(0, 2)).toEqual(['event:true:true', 'proof:true:true']);
    expect(steps.slice(2).map((step) => step.split(':')[0])).toEqual(['board', 'page', 'board', 'board']);
    expect(new Set(steps.slice(2).map((step) => step.split(':')[1])).size).toBe(1);
    expect(saved()?.landedPaths).toEqual([['board.json']]);
    expect(deps.warned[0]).toContain('disk full');
  });

  it('returns a proof refusal as it is, with no write or second call', async () => {
    const { deps, saved } = await setup();
    const steps: string[] = [];
    const stopped = failure('the owner store lock is held');
    const result = await commitBoardChange(deps, LAYOUT, pageRequest(deps, steps, { beforeWrite: async () => {
      steps.push('proof');
      return stopped;
    } }));
    expect(result).toEqual(stopped);
    expect(steps).toEqual(['event:true:true', 'proof']);
    expect(deps.files.get(BOARD)).toBe(BOARD_BEFORE);
    expect(deps.files.has(PAGE)).toBe(false);
    expect(saved()?.landedPaths).toEqual([]);
  });

  it.each(['lost lock', 'moved head', 'partial undo', 'staged change', 'changed board text', 'second write fails'])(
    'reports the remaining state after a page write fails: %s', async (fault) => {
      const { deps, saved } = await setup({ waiting: '{"rows":[]}\n' });
      const steps: string[] = [];
      let failedPage = false;
      const watched = withFailingWrites({ ...deps, run: async (cmd, args, opts) => {
        if (failedPage && fault === 'moved head' && args.includes('rev-parse') && args.at(-1) === 'HEAD') {
          return exited(0, `${'a'.repeat(40)}\n`);
        }
        if (failedPage && fault === 'staged change' && args.includes('status')) return exited(0, 'M  other.md\0');
        return deps.run(cmd, args, opts);
      } }, (path, attempt) => {
        if (path === PAGE) {
          failedPage = true;
          if (fault === 'lost lock') deps.files.delete(LOCK_FILE);
          if (fault === 'changed board text') deps.seed(WAITING, '{"rows":[1]}\n');
          return true;
        }
        if (path === BOARD) steps.push('board write');
        return path === BOARD && ((fault === 'partial undo' && attempt === 2) || (fault === 'second write fails' && attempt === 3));
      });
      const error = await failureOf(watched, pageRequest(deps, steps, { touched: ['board.json', 'waiting.json'] }));
      expect(saved()?.landedPaths).toEqual([]);
      expect(steps.filter((step) => step.startsWith('proof:'))).toEqual(['proof:true:true']);
      expect(steps.filter((step) => step === 'board write')).toHaveLength(
        fault === 'second write fails' ? 3 : fault === 'lost lock' || fault === 'moved head' ? 1 : 2);
      expect(error.message).toContain('disk full');
      if (fault === 'lost lock') expect(error).toMatchObject({ commitOutcome: 'part', lockLost: true });
      if (fault === 'moved head') expect(error).toMatchObject({ commitOutcome: 'part', headMoved: true });
      if (fault === 'partial undo') expect(error.commitOutcome).toBe('part');
      if (fault === 'staged change') expect(error.message).toContain('staged changes');
      if (fault === 'changed board text') expect(error.message).toContain('The board files changed before the second try.');
      if (fault === 'second write fails') expect(error.message.match(/disk full/g)).toHaveLength(2);
    },
  );
});
