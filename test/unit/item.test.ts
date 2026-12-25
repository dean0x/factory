import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { exitCodeOf, failure, usageError, type CliError, type CliResult } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { localBoardOf } from '../../src/commands/board-open.js';
import { runItem, type ItemOptions } from '../../src/commands/item.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import type { Deps } from '../../src/core/deps.js';
import { recordGuards } from '../../src/core/guard-records.js';
import { recordDelegation } from '../../src/core/owner-record.js';
import { ok } from '../../src/core/result.js';
import { toolNames } from '../../src/core/tools.js';
import { guardsFor } from '../../src/guards/registry.js';
import { approvalOptions, boardKeys, boardTextLimits, commandLines, commands, commandText, env, files as fileNames, guardIds, maxFileBytes, program, reservedFieldNames, stateLock } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import type { CheckedRecord, RecipeRegistry, RecordCheck, RecordCheckInput } from '../../src/recipes/entry.js';
import { softwareBoard } from '../../src/recipes/software/board.js';
import { mergeCheck } from '../../src/recipes/software/github-pr.js';
import { softwareGuardIds } from '../../src/recipes/software/guard-parts.js';
import { softwareQueueKey } from '../../src/recipes/software/words.js';
import { branchOf, workCopyOf, writeWorkerRecord } from '../../src/workers/registry.js';
import { APPROVAL_ID, APPROVAL_LINK, approvalAnswer, approvalRelay, approvalRequest } from '../helpers/approval-go.js';
import { boardNode, boardText, itemRecord, type BoardNodeOptions } from '../helpers/board-node.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { BOARD_PATH, LAYOUT, LOG_PATH, WAITING_PATH, type BoardRepo } from '../helpers/board-repo.js';
import { exited, missingProgram, registerRoot, withFsWatch, type FakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { HOME, HOOK, linkAt, STATE } from '../helpers/guard-fixture.js';
import {
  FOLDER_ORIGINS, GUARD_STORE, guardStatesOf, guardStoreText, OTHER_NODE_ID, seedGuardedHome, withFirstConfigReadFault, withGuardsOff, type GuardedSetup,
} from '../helpers/guarded-node.js';
import { publishBoard, publishRecipe, publishRegistry } from '../helpers/publish-recipe.js';
import { sampleBoard, sampleConfig, sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';

const BASE: ItemOptions = {
  home: HOME,
  words: [],
  title: undefined,
  text: undefined,
  track: undefined,
  epic: undefined,
  fields: [],
  state: undefined,
  stage: undefined,
  all: false,
  follow: false,
  ref: undefined,
  project: undefined,
  reason: undefined,
  json: false,
};

const TRACKS = [
  { id: 'core', name: 'Core', roadmap: true },
  { id: 'docs', name: 'Docs', roadmap: false },
];

const START = boardText([itemRecord('B-1', { stage: 'ticket' })], TRACKS);

const LOCKS = LAYOUT.locksDir;

const run = (repo: BoardRepo, overrides: Partial<ItemOptions>, registry: RecipeRegistry = recipes): Promise<CliResult<CommandOutput>> =>
  runItem(repo.deps, { ...BASE, ...overrides }, registry);

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

const exitOf = <T>(result: CliResult<T>): number => exitCodeOf[errorOf(result).kind];

/** The text that a person reads for the output of a command. */
const outputOf = (result: CliResult<CommandOutput>): string => plainText(valueOf(result));

const textOf = async (repo: BoardRepo, overrides: Partial<ItemOptions>): Promise<string> => outputOf(await run(repo, overrides));

/** The board file, the commits and the lock are as they were: the command stopped before it changed anything. */
const expectUntouched = (repo: BoardRepo, board: string): void => {
  expect(repo.commits).toEqual([]);
  expect(repo.textOf(fileNames.board)).toBe(board);
  expect(repo.deps.files.has(join(LOCKS, `${stateLock.name}${stateLock.lock.suffix}`))).toBe(false);
};

describe.each(FOLDER_ORIGINS)('item add in %s while the hook of the delete guard is missing', (_folder, origin) => {
  it.each(guardStatesOf(guardIds.deleteGuard))('stops with exit 4 and no commit only while the delete guard counts as on: %s', async (_state, setup, on) => {
    const off = setup.off ?? [];
    const config = withGuardsOff(sampleConfigWithBoard(), off);
    const repo = await boardNode({ board: START, config });
    registerRoot(repo.deps, HOME, config.core.node.id, [], origin);
    if (setup.record !== false) repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
    repo.deps.files.delete(HOOK);
    const sink = captureSink();
    const code = await runCli(['item', 'add', '--title', 'New', '--field', 'priority=P1', '--home', HOME], repo.deps, sink);
    expect(code, sink.errors.join('')).toBe(on ? 4 : 0);
    expect(repo.commits).toHaveLength(on ? 0 : 1);
  });
});

describe.each(FOLDER_ORIGINS)('item add in %s on a board file that lost an item id since the last commit', (_folder, origin) => {
  const HEAD = boardText([itemRecord('B-1', { stage: 'ticket' }), itemRecord('B-2', { stage: 'ticket' })], TRACKS);
  const LOST = boardText([itemRecord('B-2', { stage: 'ticket' })], TRACKS);

  it.each(guardStatesOf(guardIds.deleteGuard))('stops with exit 4 and no commit only while the delete guard counts as on: %s', async (_state, setup, on) => {
    const off = setup.off ?? [];
    const config = withGuardsOff(sampleConfigWithBoard(), off);
    const repo = await boardNode({ board: LOST, head: HEAD, config });
    registerRoot(repo.deps, HOME, config.core.node.id, [], origin);
    if (setup.record !== false) repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
    const sink = captureSink();
    const code = await runCli(['item', 'add', '--title', 'New', '--field', 'priority=P1', '--home', HOME], repo.deps, sink);
    expect(code, sink.errors.join('')).toBe(on ? 4 : 0);
    expect(sink.errors.join('').includes('this change removes the item id B-1')).toBe(on);
    expect(repo.commits).toHaveLength(on ? 0 : 1);
  });
});

describe.each(FOLDER_ORIGINS)('item add in %s with the guard of git safety', (_folder, origin) => {
  const CASES = [
    ['a staged change of the owner', '--untracked-files=all', exited(0, 'M  owner.json\0'), 1, 'has staged changes: owner.json'],
    ['a git config that names a program', '--show-scope', exited(0, 'local\0filter.lfs.clean\ngit-lfs clean\0'), 4, 'filter.lfs.clean'],
  ] as const;

  describe.each(CASES)('on a state repo with %s', (_case, word, answer, code, text) => {
    it.each(guardStatesOf(guardIds.gitSafety))('stops with no commit only while the guard counts as on: %s', async (_state, setup, on) => {
      const off = setup.off ?? [];
      const config = withGuardsOff(sampleConfigWithBoard(), off);
      const repo = await boardNode({ config });
      registerRoot(repo.deps, HOME, config.core.node.id, [], origin);
      if (setup.record !== false) repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
      const run: FakeDeps['run'] = (command, args, options) =>
        args[1] === STATE && args.includes(word) ? Promise.resolve(answer) : repo.deps.run(command, args, options);
      const sink = captureSink();
      const exit = await runCli(['item', 'add', '--title', 'New', '--field', 'priority=P1', '--home', HOME], { ...repo.deps, run }, sink);
      expect(exit, sink.errors.join('')).toBe(on ? code : 0);
      expect(sink.errors.join('').includes(text)).toBe(on);
      expect(repo.commits).toHaveLength(on ? 0 : 1);
    });
  });
});

describe('item: each write is one state commit of the local files', () => {
  /** Two items, so that a rank has a target. */
  const BOARD = boardText([itemRecord('B-1', { stage: 'ticket' }), itemRecord('B-2', { stage: 'ticket' })], TRACKS);

  const WRITES: readonly (readonly [string, Partial<ItemOptions>])[] = [
    ['add', { words: ['add'], title: 'New', fields: ['priority=P1'] }],
    ['update', { words: ['update', 'B-1'], title: 'Changed' }],
    ['move to a state', { words: ['move', 'B-1'], state: 'doing' }],
    ['move to a stage', { words: ['move', 'B-1'], stage: 'building' }],
    ['close', { words: ['close', 'B-1'] }],
    ['close with a reason', { words: ['close', 'B-1'], reason: 'Work is complete' }],
    ['note', { words: ['note', 'B-1', 'Work started'] }],
    ['rank', { words: ['rank', 'B-1'], after: 'B-2' }],
  ];

  it.each(WRITES)('item %s makes one commit that holds only the board file', async (_name, overrides) => {
    const repo = await boardNode({ board: BOARD });
    expect((await run(repo, overrides)).ok).toBe(true);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });
});

describe('item add with a chosen number', () => {
  const board = boardText([itemRecord('B-1'), itemRecord('B-3')]);
  const add = ['item', 'add', '--title', 'New', '--field', 'priority=P1', '--home', HOME];

  it('uses a higher number and assigns the number after it on the next plain add', async () => {
    const repo = await boardNode({ board });
    const sink = captureSink();
    expect(await runCli([...add, '--id', 'B-999999'], repo.deps, sink)).toBe(0);
    expect(sink.out.join('')).toContain('Added B-999999: New');
    expect(await runCli(add, repo.deps, sink)).toBe(0);
    expect(sink.out.join('')).toContain('Added B-1000000: New');
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board], [fileNames.board]]);
  });

  it.each([
    ['B-3', 'higher than the highest item ID, B-3'],
    ['B-2', 'higher than the highest item ID, B-3'],
    ['B-04', 'B-1 to B-999999 with no leading zero'],
    ['B-1000000', 'B-1 to B-999999 with no leading zero'],
  ])('refuses the chosen ID %s without a write', async (id, reason) => {
    const repo = await boardNode({ board });
    const sink = captureSink();
    expect(await runCli([...add, '--id', id], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain(reason);
    expectUntouched(repo, board);
  });
});

describe('item update in one edit', () => {
  const before = '2030-01-01T00:00:00.000Z';
  const board = boardText([itemRecord('B-1', { stage: 'plan-review', stage_at: before, epic: 'Delivery', track: 'core', type: 'bug' })], TRACKS);

  it('clears optional keys in one commit and leaves the bytes on a repeat', async () => {
    const repo = await boardNode({ board });
    const args = ['item', 'update', 'B-1', '--clear', 'epic', '--clear', 'track', '--clear', 'type', '--home', HOME];
    expect(await runCli(args, repo.deps, captureSink())).toBe(0);
    expect(itemIn(repo, 'B-1')).not.toHaveProperty('epic');
    expect(itemIn(repo, 'B-1')).not.toHaveProperty('track');
    expect(itemIn(repo, 'B-1')).not.toHaveProperty('type');
    const saved = repo.textOf(fileNames.board);
    expect(await runCli(args, repo.deps, captureSink())).toBe(0);
    expect(repo.textOf(fileNames.board)).toBe(saved);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it.each([
    ['priority', [], 'required field priority'],
    ['stage_at', [], 'not an optional item field'],
    ['missing', [], 'not an optional item field'],
    ['epic', ['--epic', 'Support'], 'can not clear and set'],
    ['type', ['--field', 'type=chore'], 'can not clear and set'],
  ] as const)('refuses a clear of %s with no write', async (name, extra, reason) => {
    const repo = await boardNode({ board });
    const sink = captureSink();
    expect(await runCli(['item', 'update', 'B-1', '--clear', name, ...extra, '--home', HOME], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain(reason);
    expectUntouched(repo, board);
  });

  it.each([
    [board, ['--stage', 'plan-approved'], 4, 'needs the stage time pin'],
    [board, ['--stage', 'plan-approved', '--since', before], 2, '--since is not for factory item update'],
    [boardText([itemRecord('B-1', { stage: 'planning' })]), ['--stage', 'building'], 4, 'can not skip plan-review'],
    [board, ['--stage', 'merged'], 2, 'is set only by'],
  ] as const)('keeps the title when a move is refused', async (start, args, code, reason) => {
    const repo = await boardNode({ board: start });
    const sink = captureSink();
    expect(await runCli(['item', 'update', 'B-1', '--title', 'New', ...args, '--home', HOME], repo.deps, sink)).toBe(code);
    expect(sink.errors.join('')).toContain(reason);
    expectUntouched(repo, start);
  });

  it('adds an item in a declared state and refuses an undeclared state', async () => {
    const repo = await boardNode({ board });
    const add = ['item', 'add', '--title', 'New', '--field', 'priority=P1', '--home', HOME, '--state'];
    const sink = captureSink();
    expect(await runCli([...add, 'other'], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('unknown state "other"');
    expectUntouched(repo, board);
    expect(await runCli([...add, 'blocked'], repo.deps, captureSink())).toBe(0);
    expect(itemIn(repo, 'B-2')).toMatchObject({ status: 'blocked' });
    expect(repo.commits).toHaveLength(1);
  });
});

describe('item: the parent field', () => {
  const board = boardText([itemRecord('B-1'), itemRecord('B-2')]);
  const setup = sampleBoard();
  const config = sampleConfigWithBoard({ ...setup, fields: [...(setup.fields ?? []), { name: 'part-of', target: 'item', kind: 'item', required: false }] });

  it('sets the declared field by either flag and permits a cycle', async () => {
    const repo = await boardNode({ board, config });
    const sink = captureSink();
    expect(await runCli(['item', 'update', 'B-1', '--field', 'part-of=B-2', '--home', HOME], repo.deps, sink)).toBe(0);
    expect(await runCli(['item', 'update', 'B-2', '--parent', 'B-1', '--home', HOME], repo.deps, sink)).toBe(0);
    expect(itemIn(repo, 'B-1')).toMatchObject({ 'part-of': 'B-2' });
    expect(itemIn(repo, 'B-2')).toMatchObject({ 'part-of': 'B-1' });
    expect(await runCli(['item', 'add', '--title', 'New', '--field', 'priority=P1', '--parent', 'B-1', '--home', HOME], repo.deps, sink)).toBe(0);
    expect(itemIn(repo, 'B-3')).toMatchObject({ 'part-of': 'B-1' });
    expect(repo.commits).toHaveLength(3);
  });

  it.each([
    [config, '--parent', 'B-7', 'has no item "B-7"'],
    [config, '--parent', 'B-1', 'must not name the item itself'],
    [config, '--field', 'part-of=B-7', 'has no item "B-7"'],
    [config, '--field', 'part-of=other', 'takes an item id'],
    [sampleConfigWithBoard(), '--parent', 'B-2', 'declares no parent field'],
  ] as const)('refuses an invalid parent without a write', async (setupConfig, flag, value, reason) => {
    const repo = await boardNode({ board, config: setupConfig });
    const sink = captureSink();
    expect(await runCli(['item', 'update', 'B-1', flag, value, '--home', HOME], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain(reason);
    expectUntouched(repo, board);
  });
});

describe('item: the fields of the setup', () => {
  it('stores a priority and a type on add, and changes them on update', async () => {
    const repo = await boardNode({ board: START });
    expect(await textOf(repo, { words: ['add'], title: 'New', track: 'core', fields: ['priority=P1', 'type=bug'] })).toContain('B-2');
    const added = repo.textOf(fileNames.board) ?? '';
    expect(added).toContain('"priority": "P1"');
    expect(added).toContain('"type": "bug"');
    valueOf(await run(repo, { words: ['update', 'B-2'], fields: ['priority=P2'] }));
    expect(repo.textOf(fileNames.board)).toContain('"priority": "P2"');
    expect(repo.textOf(fileNames.board)).toContain('"type": "bug"');
  });

  it('refuses a value outside the list with exit 2, names the field, and changes no file', async () => {
    const repo = await boardNode({ board: START });
    const error = errorOf(await run(repo, { words: ['add'], title: 'New', fields: ['priority=P9'] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('priority');
    expectUntouched(repo, START);
  });

  it('refuses a field that the setup does not declare with exit 2, names the field, and changes no file', async () => {
    const repo = await boardNode({ board: START });
    const error = errorOf(await run(repo, { words: ['update', 'B-1'], fields: ['colour=red'] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('colour');
    expectUntouched(repo, START);
  });

  it('gives a new setup with no board block no field, and no state: add exits 2 and points to the examples', async () => {
    const repo = await boardNode({ board: START, config: sampleConfig() });
    const added = errorOf(await run(repo, { words: ['add'], title: 'New' }));
    expect(exitCodeOf[added.kind]).toBe(2);
    expect(added.message).toContain('examples/');
    const field = errorOf(await run(repo, { words: ['update', 'B-1'], fields: ['priority=P1'] }));
    expect(exitCodeOf[field.kind]).toBe(2);
    expect(field.message).toContain('priority');
    expect(field.message).toContain('declares none');
    expectUntouched(repo, START);
  });
});

describe('item move with a stage', () => {
  it('sets the stage, keeps the status, and prints one line with the id and the old and new stage', async () => {
    const repo = await boardNode({ board: START });
    const text = await textOf(repo, { words: ['move', 'B-1'], stage: 'building' });
    expect(text.trimEnd().split('\n')).toEqual(['B-1 stage: ticket -> building']);
    const stored = repo.textOf(fileNames.board) ?? '';
    expect(stored).toContain('"stage": "building"');
    expect(stored).toContain('"status": "open"');
  });

  it('moves an item to plan review and keeps its stored stage list', async () => {
    const stages = ['ticket', 'planning', 'plan-approved', 'building', 'review', 'fixes', 'merged', 'released'];
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'planning', stages })]) });
    const at = repo.deps.now().toISOString();
    const text = await textOf(repo, { words: ['move', 'B-1'], stage: 'plan-review' });
    expect(text.trimEnd()).toBe('B-1 stage: planning -> plan-review');
    expect(JSON.parse(repo.textOf(fileNames.board) ?? '')).toMatchObject({ items: [{ stage: 'plan-review', [boardKeys.stageAt]: at, stages }] });
    expect(repo.commits).toHaveLength(1);
  });

  it('works in a new setup with no board block', async () => {
    const repo = await boardNode({ board: START, config: sampleConfig() });
    const text = await textOf(repo, { words: ['move', 'B-1'], stage: 'review' });
    expect(text).toContain('B-1 stage: ticket -> review');
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses an unknown stage with exit 2, lists the stages, and changes no file', async () => {
    const repo = await boardNode({ board: START });
    const error = errorOf(await run(repo, { words: ['move', 'B-1'], stage: 'nope' }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain((softwareBoard.stages ?? []).join(', '));
    expectUntouched(repo, START);
  });

  it('refuses a stage when the recipe has no stage list, with exit 2', async () => {
    const repo = await boardNode({ board: START });
    const bare: RecipeRegistry = [{ ...recipes[0], board: { queueKey: softwareQueueKey } }];
    expect(exitOf(await run(repo, { words: ['move', 'B-1'], stage: 'building' }, bare))).toBe(2);
    expectUntouched(repo, START);
  });

  it('refuses the state flag and the stage flag together, with exit 2, before it reads a file', async () => {
    const repo = await boardNode({ board: START });
    const touched: string[] = [];
    const result = await runItem(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, words: ['move', 'B-1'], state: 'doing', stage: 'building' }, recipes);
    expect(exitOf(result)).toBe(2);
    expect(touched).toEqual([]);
    expectUntouched(repo, START);
  });

  it('needs one of the state flag and the stage flag', async () => {
    const repo = await boardNode({ board: START });
    expect(exitOf(await run(repo, { words: ['move', 'B-1'] }))).toBe(2);
    expectUntouched(repo, START);
  });

  it('makes no commit for a move to the current stage, exits 0, and says that nothing changed', async () => {
    const repo = await boardNode({ board: START });
    const text = await textOf(repo, { words: ['move', 'B-1'], stage: 'ticket' });
    expect(text).toContain('B-1 stage: ticket (no change)');
    expectUntouched(repo, START);
  });

  it('gives a new item the first stage of the recipe', async () => {
    const repo = await boardNode({ board: START });
    valueOf(await run(repo, { words: ['add'], title: 'New', fields: ['priority=P1'] }));
    const stored = repo.textOf(fileNames.board) ?? '';
    const added = stored.slice(stored.indexOf('"B-2"'));
    expect(added).toContain(`"stage": "${softwareBoard.stages?.[0]}"`);
  });

  it('refuses a stage that only a flow sets with exit 2, names the flow, and takes no lock', async () => {
    const repo = await boardNode({ board: START });
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    for (const [stage, flow] of Object.entries(softwareBoard.flowOnly ?? {})) {
      const error = errorOf(await runItem(watched, { ...BASE, words: ['move', 'B-1'], stage }, recipes));
      expect(exitCodeOf[error.kind]).toBe(2);
      expect(error.message).toContain(flow);
    }
    expect(touched.filter((path) => path.includes(LOCKS))).toEqual([]);
    expectUntouched(repo, START);
  });

  it('names the flow that the recipe data gives, for a recipe that is not the software recipe', async () => {
    const stage = Object.keys(publishBoard.flowOnly ?? {})[0] ?? '';
    const base = sampleConfig();
    const config: FactoryConfig = {
      ...base,
      core: { ...base.core, approval: { publish: 'owner', send: 'owner' } },
      recipe: { id: publishRecipe.id, variant: 'plain', projects: [] },
      entry: publishRecipe,
    };
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'draft' })], []).replace('"merge"', `"${publishBoard.queueKey}"`), config });
    const error = errorOf(await run(repo, { words: ['move', 'B-1'], stage }, publishRegistry));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(publishBoard.flowOnly?.[stage] ?? 'missing');
    expect(error.message).not.toContain(softwareBoard.flowOnly?.merged ?? 'missing');
    expect(repo.commits).toEqual([]);
  });

  it('keeps the status on a stage move, and keeps the stage on a close', async () => {
    const repo = await boardNode({ board: START });
    valueOf(await run(repo, { words: ['move', 'B-1'], stage: 'review' }));
    valueOf(await run(repo, { words: ['close', 'B-1'] }));
    const stored = repo.textOf(fileNames.board) ?? '';
    expect(stored).toContain('"status": "done"');
    expect(stored).toContain('"stage": "review"');
    expect(repo.commits).toHaveLength(2);
  });

  it('moves the state and keeps the stage', async () => {
    const repo = await boardNode({ board: START });
    expect(await textOf(repo, { words: ['move', 'B-1'], state: 'doing' })).toContain('B-1 state: open -> doing');
    expect(repo.textOf(fileNames.board)).toContain('"stage": "ticket"');
  });
});

describe('item add and update with a track', () => {
  it('stores a listed track id on add and on update', async () => {
    const repo = await boardNode({ board: START });
    valueOf(await run(repo, { words: ['add'], title: 'New', track: 'core', fields: ['priority=P1'] }));
    valueOf(await run(repo, { words: ['update', 'B-1'], track: 'docs' }));
    const stored = repo.textOf(fileNames.board) ?? '';
    expect(stored).toContain('"track": "core"');
    expect(stored).toContain('"track": "docs"');
  });

  it.each([
    ['add', { words: ['add'], title: 'New', track: 'nope', fields: ['priority=P1'] }],
    ['update', { words: ['update', 'B-1'], track: 'nope' }],
  ] as const)('item %s with an unknown track exits 2, lists the track ids, and writes nothing', async (_name, overrides) => {
    const repo = await boardNode({ board: START });
    const error = errorOf(await run(repo, overrides));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('core, docs');
    expectUntouched(repo, START);
  });

  it('gives a new item the id after the highest one, so no id that exists is used again, closed items included', async () => {
    const board = boardText([itemRecord('B-1', { status: 'done' }), itemRecord('B-5')], TRACKS);
    const repo = await boardNode({ board });
    expect(await textOf(repo, { words: ['add'], title: 'New', fields: ['priority=P1'] })).toContain('Added B-6');
  });
});

describe('item move: relay an owner move', () => {
  const STAMP = '2029-12-31T23:59:59.000Z';
  const DECOY_STAMP = '2029-12-31T23:59:58.000Z';
  const boardForRelay = (extra: Record<string, unknown> = {}): string => boardText([
    itemRecord('B-2', { stage: 'plan-review', [boardKeys.stageAt]: DECOY_STAMP }),
    itemRecord('B-1', { stage: 'plan-review', [boardKeys.stageAt]: STAMP, ...extra }),
  ]);
  const relayEnv = { PATH: '/bin', XDG_STATE_HOME: '/state', [env.claudeCode]: '1' };
  const relay = async (repo: BoardRepo, target: readonly string[] = ['--stage', 'plan-approved'], stamp = STAMP) => {
    const sink = captureSink();
    const code = await runCli(['item', 'move', 'B-1', ...target, '--since', stamp, '--home', HOME], repo.deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it('accepts the exact stage time outside a factory session and labels the commit as a relay, not proof', async () => {
    const repo = await boardNode({ board: boardForRelay(), env: relayEnv });
    const result = await relay(repo);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toBe('B-1 stage: plan-review -> plan-approved\n');
    expect(JSON.parse(repo.textOf(fileNames.board) ?? '')).toMatchObject({ items: [
      { id: 'B-2', stage: 'plan-review', [boardKeys.stageAt]: DECOY_STAMP },
      { id: 'B-1', stage: 'plan-approved', [boardKeys.stageAt]: repo.deps.now().toISOString() },
    ] });
    expect(repo.commits).toEqual([{ message: 'chore: move item B-1 (reported owner move, relayed; not proven)', staged: [fileNames.board] }]);
    expect(repo.deps.files.has(join('/state', program, fileNames.ownerRecords))).toBe(false);
  });

  it.each([
    { name: 'the same time in a different form', extra: {}, stamp: '2029-12-31T23:59:59Z', reason: 'does not match the stored stage time' },
    { name: 'no stored stage time', extra: { [boardKeys.stageAt]: undefined }, stamp: STAMP, reason: 'has no stored stage time' },
    { name: 'a pin that matches invalid stored text', extra: { [boardKeys.stageAt]: 'not-a-time' }, stamp: 'not-a-time', reason: 'has no stored stage time' },
    { name: 'the stage time of another item at plan-review', extra: {}, stamp: DECOY_STAMP, reason: 'does not match the stored stage time' },
  ])('refuses a relay with $name and changes no file', async ({ extra, stamp, reason }) => {
    const board = boardForRelay(extra);
    const repo = await boardNode({ board, env: relayEnv });
    const result = await relay(repo, ['--stage', 'plan-approved'], stamp);
    expect(result.code, result.err).toBe(4);
    expect(result.err).toContain(reason);
    expect(result.err).toContain("Move it back to planning, or wait for the owner's move.");
    expectUntouched(repo, board);
  });

  it.each(['planning', 'plan-approved'])('refuses the relay when the item is at %s', async (stage) => {
    const board = boardForRelay({ stage });
    const repo = await boardNode({ board, env: relayEnv });
    const result = await relay(repo);
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain('a stage time pin applies only to the owner gate move');
    expect(result.err).toContain('Remove the stage time pin.');
    expectUntouched(repo, board);
  });

  it('refuses the relay inside a factory session and changes no file', async () => {
    const board = boardForRelay();
    const repo = await boardNode({ board, env: { ...relayEnv, [env.session]: 'sample-session' } });
    const result = await relay(repo);
    expect(result.code, result.err).toBe(4);
    expect(result.err).toBe(
      'error: a factory session cannot relay an owner move\n' +
      'Stop here for plan review. Tell the owner. The owner runs "factory item move" from a shell outside a factory session.\n',
    );
    expectUntouched(repo, board);
  });

  it('moves an item to plan-review without a pin inside a factory session', async () => {
    const board = boardForRelay({ stage: 'planning' });
    const repo = await boardNode({ board, env: { ...relayEnv, [env.session]: 'sample-session' } });
    const sink = captureSink();
    const code = await runCli(['item', 'move', 'B-1', '--stage', 'plan-review', '--home', HOME], repo.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(repo.commits).toEqual([{ message: 'chore: move item B-1', staged: [fileNames.board] }]);
  });

  it.each([
    { name: 'a state', target: ['--state', 'doing'], reason: '--since requires --stage', hint: 'Run "factory item --help".' },
    { name: 'no stage flag', target: [], reason: '--since requires --stage', hint: 'Run "factory item --help".' },
    { name: 'a stage other than the approval stage', target: ['--stage', 'planning'], reason: 'only to the owner gate move', hint: 'Remove the stage time pin.' },
  ])('returns a usage error for a pin with $name', async ({ target, reason, hint }) => {
    const board = boardForRelay();
    const repo = await boardNode({ board, env: relayEnv });
    const result = await relay(repo, target);
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain(reason);
    expect(result.err).toContain(hint);
    expectUntouched(repo, board);
  });
});

describe('item: the words and the flags are checked before the node is read (exit 2)', () => {
  const BAD: readonly (readonly [string, Partial<ItemOptions>, string, string?])[] = [
    ['no subcommand', { words: [] }, 'needs a subcommand'],
    ['an unknown subcommand', { words: ['remove', 'B-1'] }, 'add, update, move, close, list, record, unassign, doc, note, rank'],
    ['add with no title', { words: ['add'] }, '--title'],
    ['add with an id', { words: ['add', 'B-9'], title: 'New' }, 'takes no argument'],
    ['update with no id', { words: ['update'], title: 'x' }, 'the id of an item'],
    ['update with nothing to change', { words: ['update', 'B-1'] }, 'at least one of'],
    ['close with a flag of another subcommand', { words: ['close', 'B-1'], title: 'x' }, '--title is not for'],
    ['close with a stage time pin', { words: ['close', 'B-1'], since: '2029-12-31T23:59:59.000Z' }, '--since is not for'],
    ['record with a stage time pin', { words: ['record', 'B-1'], ref: '12', since: '2029-12-31T23:59:59.000Z' }, '--since is not for'],
    ['list with a flag of another subcommand', { words: ['list'], stage: 'ticket' }, '--stage is not for'],
    ['a field with no value separator', { words: ['add'], title: 'New', fields: ['priority'] }, 'NAME=VALUE'],
    ['a field given twice', { words: ['add'], title: 'New', fields: ['priority=P1', 'priority=P2'] }, 'given twice'],
    [
      'list that follows, with the JSON flag',
      { words: ['list'], json: true, follow: true },
      'factory item list --follow has no --json output',
      'Run "factory item list --json" for one document, or use --follow alone for the text view.',
    ],
    ['add with the flag to follow', { words: ['add'], title: 'New', follow: true }, '--follow is not for'],
    ['move with the flag to follow', { words: ['move', 'B-1'], stage: 'building', follow: true }, '--follow is not for'],
    ['close with the flag to follow', { words: ['close', 'B-1'], follow: true }, '--follow is not for'],
    ['record with no id', { words: ['record'], ref: '12' }, 'the id of an item'],
    ['record with no reference', { words: ['record', 'B-1'] }, 'needs --ref'],
    ['record with a flag of another subcommand', { words: ['record', 'B-1'], ref: '12', title: 'x' }, '--title is not for'],
    ['list with the reference flag', { words: ['list'], ref: '12' }, '--ref is not for'],
    ['update with the project flag', { words: ['update', 'B-1'], title: 'x', project: 'web' }, '--project is not for'],
    ['unassign with no id', { words: ['unassign'] }, 'the id of an item'],
    ['unassign with a flag of another subcommand', { words: ['unassign', 'B-1'], ref: '12' }, '--ref is not for'],
    ['move with the epic flag', { words: ['move', 'B-1'], stage: 'building', epic: 'Launch' }, '--epic is not for'],
    ['close with the epic flag', { words: ['close', 'B-1'], epic: 'Launch' }, '--epic is not for'],
    ['record with the epic flag', { words: ['record', 'B-1'], ref: '12', epic: 'Launch' }, '--epic is not for'],
    ['unassign with the epic flag', { words: ['unassign', 'B-1'], epic: 'Launch' }, '--epic is not for'],
    ['doc with the epic flag', { words: ['doc', 'B-1', 'docs/design.md'], epic: 'Launch' }, '--epic is not for'],
    ['doc with no argument', { words: ['doc'] }, 'two arguments'],
    ['doc with an id and no path', { words: ['doc', 'B-1'] }, 'two arguments'],
    ['doc with a third argument', { words: ['doc', 'B-1', 'docs/design.md', 'docs/more.md'] }, 'two arguments'],
    ['doc with a flag of another subcommand', { words: ['doc', 'B-1', 'docs/design.md'], title: 'x' }, '--title is not for'],
    ['doc with the flag to follow', { words: ['doc', 'B-1', 'docs/design.md'], follow: true }, '--follow is not for'],
    ['note with no argument', { words: ['note'] }, 'note takes two arguments: the id of an item and the text of the note in quotes'],
    ['note with no text', { words: ['note', 'B-1'] }, 'note takes two arguments'],
    ['note with a third argument', { words: ['note', 'B-1', 'Work started', 'again'] }, 'note takes two arguments'],
    ['rank with no id', { words: ['rank'], first: true }, 'rank takes one argument: the id of an item'],
    ['rank with a second word', { words: ['rank', 'B-1', 'B-2'], first: true }, 'rank takes one argument: the id of an item'],
    ['rank with no place', { words: ['rank', 'B-1'] }, 'rank needs one of --after, --first and --last'],
    ['rank first and last', { words: ['rank', 'B-1'], first: true, last: true }, 'rank takes one of --after, --first and --last, not more than one'],
    ['rank after an item and first', { words: ['rank', 'B-1'], after: 'B-2', first: true }, 'rank takes one of --after, --first and --last, not more than one'],
    ['rank after an item and last', { words: ['rank', 'B-1'], after: 'B-2', last: true }, 'rank takes one of --after, --first and --last, not more than one'],
    ['rank with all three places', { words: ['rank', 'B-1'], after: 'B-2', first: true, last: true }, 'not more than one'],
    ['rank with an empty after value and first', { words: ['rank', 'B-1'], after: '', first: true }, 'not more than one'],
    ['rank with the state flag', { words: ['rank', 'B-1'], first: true, state: 'doing' }, '--state is not for factory item rank'],
    ['rank with the stage flag', { words: ['rank', 'B-1'], first: true, stage: 'building' }, '--stage is not for factory item rank'],
    ['rank with the title flag', { words: ['rank', 'B-1'], first: true, title: 'x' }, '--title is not for factory item rank'],
    ['rank with the flag to follow', { words: ['rank', 'B-1'], first: true, follow: true }, '--follow is not for factory item rank'],
    ['move with an empty after value', { words: ['move', 'B-1'], stage: 'building', after: '' }, '--after is not for factory item move'],
  ];
  const NO_REASON: readonly (readonly [string, Partial<ItemOptions>])[] = [
    ['add', { words: ['add'], title: 'New' }],
    ['update', { words: ['update', 'B-1'], title: 'New' }],
    ['move', { words: ['move', 'B-1'], stage: 'building' }],
    ['list', { words: ['list'] }],
    ['record', { words: ['record', 'B-1'], ref: '12' }],
    ['unassign', { words: ['unassign', 'B-1'] }],
    ['doc', { words: ['doc', 'B-1', 'docs/design.md'] }],
    ['note', { words: ['note', 'B-1', 'Work started'] }],
    ['rank', { words: ['rank', 'B-1'], first: true }],
  ];
  /** The place flags of rank. No other subcommand takes them. */
  const PLACE_FLAGS: readonly (readonly [string, Partial<ItemOptions>])[] = [
    ['--after', { after: 'B-2' }],
    ['--first', { first: true }],
    ['--last', { last: true }],
  ];
  const NO_NOTE_FLAG: readonly (readonly [string, Partial<ItemOptions>])[] = [
    ['--title', { title: 'New' }],
    ['--text', { text: 'New' }],
    ['--track', { track: 'core' }],
    ['--epic', { epic: 'Launch' }],
    ['--field', { fields: ['priority=P1'] }],
    ['--state', { state: 'doing' }],
    ['--stage', { stage: 'building' }],
    ['--all', { all: true }],
    ['--follow', { follow: true }],
    ['--ref', { ref: '12' }],
    ['--project', { project: 'web' }],
    ...PLACE_FLAGS,
  ];

  const WRONG_FLAGS = [
    ...NO_REASON.map(([name, options]) => [`${name} with a reason`, { ...options, reason: 'Work stopped' }, `--reason is not for factory item ${name}`] as const),
    ...NO_NOTE_FLAG.map(([flag, options]) => [`note with ${flag}`, { ...options, words: ['note', 'B-1', 'Work started'] }, `${flag} is not for factory item note`] as const),
    ...PLACE_FLAGS.flatMap(([flag, options]) => [
      [`move with ${flag}`, { ...options, words: ['move', 'B-1'], stage: 'building' }, `${flag} is not for factory item move`] as const,
      [`update with ${flag}`, { ...options, words: ['update', 'B-1'], title: 'x' }, `${flag} is not for factory item update`] as const,
    ]),
  ];

  const refusals = [...BAD, ...WRONG_FLAGS].map(([name, overrides, message, hint]) => ({ name, overrides, message, hint }));

  it.each(refusals)('$name exits 2 and touches no file', async ({ overrides, message, hint }) => {
    const repo = await boardNode({ board: START });
    const touched: string[] = [];
    const result = await runItem(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, ...overrides }, recipes);
    expect(touched).toEqual([]);
    const error = errorOf(result);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(message);
    expect(error.hint).toContain(hint ?? commandText(commands.item));
    expectUntouched(repo, START);
  });
});

describe('item rank: the order of the items on the board', () => {
  const BOARD = boardText(
    [itemRecord('B-1', { track: 'core', stage: 'ticket' }), itemRecord('B-2', { track: 'core', stage: 'ticket' }), itemRecord('B-3', { track: 'core', stage: 'ticket' })],
    TRACKS,
  );

  /** The ids of the items of the board file, in the stored order. */
  const orderOf = (repo: BoardRepo): unknown[] =>
    (JSON.parse(repo.textOf(fileNames.board) ?? '{}') as { items: Record<string, unknown>[] }).items.map((item) => item['id']);

  /** The ids in the rows of the list of one track, in the order shown. */
  const trackRowsOf = async (repo: BoardRepo): Promise<string[]> =>
    (await textOf(repo, { words: ['list'], track: 'core' }))
      .split('\n')
      .map((line) => line.trim().split(/ {2,}/)[0] ?? '')
      .filter((cell) => /^B-\d+$/.test(cell));

  const ANSWERS: readonly (readonly [string, Partial<ItemOptions>, string, Readonly<Record<string, unknown>>, readonly string[]])[] = [
    ['after an item lower in the list', { words: ['rank', 'B-1'], after: 'B-2' }, 'B-1 rank: after B-2', { id: 'B-1', after: 'B-2', place: 'after', changed: true }, ['B-2', 'B-1', 'B-3']],
    ['after an item higher in the list', { words: ['rank', 'B-3'], after: 'B-1' }, 'B-3 rank: after B-1', { id: 'B-3', after: 'B-1', place: 'after', changed: true }, ['B-1', 'B-3', 'B-2']],
    ['first', { words: ['rank', 'B-3'], first: true }, 'B-3 rank: first', { id: 'B-3', after: null, place: 'first', changed: true }, ['B-3', 'B-1', 'B-2']],
    ['last', { words: ['rank', 'B-1'], last: true }, 'B-1 rank: last', { id: 'B-1', after: null, place: 'last', changed: true }, ['B-2', 'B-3', 'B-1']],
    ['after the item before it', { words: ['rank', 'B-2'], after: 'B-1' }, 'B-2 rank: after B-1 (no change)', { id: 'B-2', after: 'B-1', place: 'after', changed: false }, ['B-1', 'B-2', 'B-3']],
    ['first for the first item', { words: ['rank', 'B-1'], first: true }, 'B-1 rank: first (no change)', { id: 'B-1', after: null, place: 'first', changed: false }, ['B-1', 'B-2', 'B-3']],
    ['last for the last item', { words: ['rank', 'B-3'], last: true }, 'B-3 rank: last (no change)', { id: 'B-3', after: null, place: 'last', changed: false }, ['B-1', 'B-2', 'B-3']],
  ];

  it.each(ANSWERS)('rank %s prints one line and the JSON answer, and stores that order', async (_name, overrides, line, json, order) => {
    const repo = await boardNode({ board: BOARD });
    const output = valueOf(await run(repo, overrides));
    expect(plainText(output).trimEnd().split('\n')).toEqual([line]);
    expect(output.json).toEqual({ schema: 'factory.item/v1', action: 'rank', ...json });
    expect(orderOf(repo)).toEqual(order);
    expect(repo.commits).toHaveLength(json['changed'] === true ? 1 : 0);
  });

  it('gives the keys of the JSON answer in a fixed order, and only ids, the place and the change mark', async () => {
    const repo = await boardNode({ board: BOARD });
    const output = valueOf(await run(repo, { words: ['rank', 'B-1'], after: 'B-3', json: true }));
    expect(Object.keys(output.json)).toEqual(['schema', 'action', 'id', 'after', 'place', 'changed']);
  });

  it('makes no commit for a rank to the place that the item has, and none for a second run of the same rank', async () => {
    const repo = await boardNode({ board: BOARD });
    expect((await textOf(repo, { words: ['rank', 'B-3'], after: 'B-2' })).trimEnd()).toBe('B-3 rank: after B-2 (no change)');
    expectUntouched(repo, BOARD);
    expect((await textOf(repo, { words: ['rank', 'B-1'], last: true })).trimEnd()).toBe('B-1 rank: last');
    const ranked = repo.textOf(fileNames.board);
    expect((await textOf(repo, { words: ['rank', 'B-1'], last: true })).trimEnd()).toBe('B-1 rank: last (no change)');
    expect(repo.commits).toHaveLength(1);
    expect(repo.textOf(fileNames.board)).toBe(ranked);
  });

  it('lists the items of a track in the new order after a rank', async () => {
    const repo = await boardNode({ board: BOARD });
    expect(await trackRowsOf(repo)).toEqual(['B-1', 'B-2', 'B-3']);
    valueOf(await run(repo, { words: ['rank', 'B-3'], after: 'B-1' }));
    expect(await trackRowsOf(repo)).toEqual(['B-1', 'B-3', 'B-2']);
  });

  /** The valid rank that each refusal below breaks in one property. */
  const VALID: Partial<ItemOptions> = { words: ['rank', 'B-1'], after: 'B-2' };

  const REFUSED: readonly (readonly [string, Partial<ItemOptions>, CliError])[] = [
    ['an id that is not an item id', { words: ['rank', 'b-1'] }, { kind: 'usage', message: '"b-1" is not an item id; an item id looks like B-12' }],
    ['a target id that is not an item id', { after: 'b-2' }, { kind: 'usage', message: '"b-2" is not an item id; an item id looks like B-12' }],
    ['an empty target id', { after: '' }, { kind: 'usage', message: '"" is not an item id; an item id looks like B-12' }],
    [
      'the same id as the item and the target',
      { after: 'B-1' },
      { kind: 'usage', message: 'the item "B-1" can not go after itself', hint: 'Give the id of another item to --after, or use --first or --last.' },
    ],
  ];

  it('takes the valid rank that each refusal below breaks, with one commit of the board file', async () => {
    const repo = await boardNode({ board: BOARD });
    expect((await textOf(repo, VALID)).trimEnd()).toBe('B-1 rank: after B-2');
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it.each(REFUSED)('refuses %s with exit 2, takes no lock and makes no commit', async (_name, change, error) => {
    const repo = await boardNode({ board: BOARD });
    const touched: string[] = [];
    const result = await runItem(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, ...VALID, ...change }, recipes);
    expect(result).toEqual({ ok: false, error });
    expect(touched.filter((path) => path.includes(LOCKS))).toEqual([]);
    expectUntouched(repo, BOARD);
  });

  it.each([
    [['B-3', '--after', 'B-1'], ['B-1', 'B-3', 'B-2']],
    [['B-3', '--first'], ['B-3', 'B-1', 'B-2']],
    [['B-1', '--last'], ['B-2', 'B-3', 'B-1']],
  ] as const)('takes the place flag from the command line: rank %j', async (words, order) => {
    const repo = await boardNode({ board: BOARD });
    const sink = captureSink();
    expect(await runCli(['item', 'rank', ...words, '--home', HOME], repo.deps, sink), sink.errors.join('')).toBe(0);
    expect(orderOf(repo)).toEqual(order);
  });

  it('counts an empty after value on the command line as given: alone it fails the id check, and with another place it is one place too many', async () => {
    const repo = await boardNode({ board: BOARD });
    const alone = captureSink();
    expect(await runCli(['item', 'rank', 'B-1', '--after=', '--home', HOME], repo.deps, alone)).toBe(2);
    expect(alone.errors.join('')).toContain('"" is not an item id');
    const both = captureSink();
    expect(await runCli(['item', 'rank', 'B-1', '--after=', '--first', '--home', HOME], repo.deps, both)).toBe(2);
    expect(both.errors.join('')).toContain('rank takes one of --after, --first and --last, not more than one');
    expectUntouched(repo, BOARD);
  });
});

describe('item add and update with an epic', () => {
  const EPIC = 'Launch week';
  const withRecord = (label = EPIC) => `${boardText([itemRecord('B-1', { epic: label })]).trimEnd().slice(0, -2)},\n  "epics": [{"id":"E-1","title":"Launch"}]\n}\n`;

  it('needs a known epic id on add or update when the board has epic records', async () => {
    const board = withRecord();
    const repo = await boardNode({ board });
    for (const options of [{ words: ['add'], title: 'New', fields: ['priority=P1'] }, { words: ['update', 'B-1'] }]) {
      const error = errorOf(await run(repo, { ...options, epic: 'E-9' }));
      expect(exitCodeOf[error.kind]).toBe(2);
      expect(error.message).toContain('the epics are: E-1');
    }
    expectUntouched(repo, board);
    const saved = valueOf(await run(repo, { words: ['update', 'B-1'], epic: 'E-1' }));
    expect(saved.json).toMatchObject({ item: { epic: 'E-1' } });
    const added = valueOf(await run(repo, { words: ['add'], title: 'New', fields: ['priority=P1'] }));
    expect(added.json).toMatchObject({ item: { epic: null } });
  });

  it('keeps the exact stored legacy label even if it exceeds the write limit', async () => {
    const epic = ` ${'x'.repeat(61)} `;
    const board = withRecord(epic);
    const repo = await boardNode({ board });
    const output = valueOf(await run(repo, { words: ['update', 'B-1'], epic }));
    expect(output.json).toMatchObject({ item: { epic } });
    expectUntouched(repo, board);
  });

  it('stores the epic on add, shows it in the JSON, and makes one commit', async () => {
    const repo = await boardNode({ board: START });
    const output = valueOf(await run(repo, { words: ['add'], title: 'New', epic: EPIC, fields: ['priority=P1'] }));
    expect(output.json).toMatchObject({ item: { id: 'B-2', epic: EPIC } });
    expect(repo.textOf(fileNames.board)).toContain(`"epic": "${EPIC}"`);
    expect(repo.commits).toHaveLength(1);
  });

  it('sets the epic on update with no other flag, and replaces it on a second update', async () => {
    const repo = await boardNode({ board: START });
    valueOf(await run(repo, { words: ['update', 'B-1'], epic: EPIC }));
    expect(repo.textOf(fileNames.board)).toContain(`"epic": "${EPIC}"`);
    const replaced = valueOf(await run(repo, { words: ['update', 'B-1'], epic: 'Next release' }));
    expect(replaced.json).toMatchObject({ item: { epic: 'Next release' } });
    expect(repo.textOf(fileNames.board)).not.toContain(EPIC);
    expect(repo.commits).toHaveLength(2);
  });

  it.each([
    ['a line break', 'Two\nlines'],
    ['a mark of text direction', `Launch${String.fromCodePoint(0x202e)}`],
    ['an empty text', ''],
    ['a text over 60 characters', 'x'.repeat(61)],
  ])('refuses an epic with %s with exit 2, names the epic, and changes no file', async (_name, epic) => {
    const repo = await boardNode({ board: START });
    const added = errorOf(await run(repo, { words: ['add'], title: 'New', epic, fields: ['priority=P1'] }));
    const updated = errorOf(await run(repo, { words: ['update', 'B-1'], epic }));
    for (const error of [added, updated]) {
      expect(exitCodeOf[error.kind]).toBe(2);
      expect(error.message).toContain('epic');
    }
    expectUntouched(repo, START);
  });

  it('names the epic flag in the flags that update needs one of', async () => {
    const repo = await boardNode({ board: START });
    const error = errorOf(await run(repo, { words: ['update', 'B-1'] }));
    expect(error.message).toContain('--epic');
  });
});

describe('item doc: link a file to an item', () => {
  const DOC = 'docs/design.md';

  const withDoc = async (board: string = START, config?: FactoryConfig): Promise<BoardRepo> => {
    const repo = await boardNode({ board, ...(config === undefined ? {} : { config }) });
    repo.deps.seed(join(HOME, DOC), '# Design\n');
    return repo;
  };

  it('adds the path to the docs of the item in one commit of the board file, and prints the item with its docs', async () => {
    const repo = await withDoc();
    const output = valueOf(await run(repo, { words: ['doc', 'B-1', DOC] }));
    expect(plainText(output).trimEnd()).toBe('Linked B-1: Item B-1');
    expect(output.json).toMatchObject({ action: 'doc', item: { id: 'B-1', docs: [DOC] } });
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
    expect(repo.textOf(fileNames.board)).toContain(DOC);
  });

  it('prints the full local doc path on one line and keeps it out of item JSON', async () => {
    const sample = sampleConfigWithBoard();
    const path = `/exports/${'guide-'.repeat(30)}\tteam`;
    const config = { ...sample, core: { ...sample.core, doc_folders: { guides: path } } };
    const repo = await boardNode({ board: START, config, env: { PATH: '/bin', HOME: '/person' } });
    repo.deps.seed(`${path}/plan.md`, 'Plan');
    const sink = captureSink();
    const args = ['item', '--home', HOME, 'doc', 'B-1', 'guides:plan.md'];
    expect(await runCli(args, repo.deps, sink)).toBe(0);
    expect(sink.out.join('')).toContain(`File: /exports/${'guide-'.repeat(30)}\\tteam/plan.md\n`);
    const json = captureSink();
    expect(await runCli([...args, '--json'], repo.deps, json)).toBe(0);
    expect(JSON.parse(json.out.join(''))).toMatchObject({ item: { docs: ['guides:plan.md'] } });
    expect(json.out.join('')).not.toContain('/exports/');
    expect(repo.commits).toHaveLength(1);
  });

  it('stores a web address as typed and shows it in the item', async () => {
    const url = 'https://Example.test/Design?lang=en#Overview';
    const repo = await withDoc();
    const output = valueOf(await run(repo, { words: ['doc', 'B-1', url] }));
    expect(output.json).toMatchObject({ action: 'doc', item: { docs: [url] } });
    expect(repo.textOf(fileNames.board)).toContain(url);
    expect(repo.commits).toHaveLength(1);
    expect(plainText(valueOf(await run(repo, { words: ['doc', 'B-1', url], remove: true }))).trimEnd()).toBe('Removed doc from B-1: Item B-1');
    expect(plainText(valueOf(await run(repo, { words: ['doc', 'B-1', url], remove: true }))).trimEnd()).toBe('No change.');
    expect(repo.commits).toHaveLength(2);
  });

  it('makes no second commit for a path that the item holds already, says so, and exits 0', async () => {
    const repo = await withDoc();
    const first = valueOf(await run(repo, { words: ['doc', 'B-1', DOC] }));
    expect(plainText(first).trimEnd()).toBe('Linked B-1: Item B-1');
    const stored = repo.textOf(fileNames.board);
    const again = valueOf(await run(repo, { words: ['doc', 'B-1', DOC] }));
    expect(plainText(again).trimEnd()).toBe(`Already linked ${DOC} to B-1.`);
    expect(again.failed).toBe(false);
    expect(again.json).toMatchObject({ item: { docs: [DOC] } });
    expect(repo.commits).toHaveLength(1);
    expect(repo.textOf(fileNames.board)).toBe(stored);
  });

  it('refuses the 11th doc with exit 2, and takes a repeat of one of the ten', async () => {
    const paths = Array.from({ length: 10 }, (_, at) => `docs/d${at}.md`);
    const board = boardText([itemRecord('B-1', { stage: 'ticket', docs: paths })], TRACKS);
    const repo = await withDoc(board);
    repo.deps.seed(join(HOME, 'docs/d3.md'), 'x');
    expect(exitOf(await run(repo, { words: ['doc', 'B-1', DOC] }))).toBe(2);
    expectUntouched(repo, board);
    valueOf(await run(repo, { words: ['doc', 'B-1', 'docs/d3.md'] }));
    expectUntouched(repo, board);
  });

  it.each([
    ['a part that starts with a dot', 'docs/.hidden/x.md'],
    ['the local config in capital letters', fileNames.localConfig.toUpperCase()],
  ])('refuses %s with exit 4 and changes no file', async (_name, path) => {
    const repo = await withDoc();
    repo.deps.seed(join(HOME, path), 'x');
    const result = await run(repo, { words: ['doc', 'B-1', path] });
    expect(exitOf(result)).toBe(4);
    expect(errorOf(result).hint).toBe('Link a file whose path has no part that starts with a dot. Do not link the factory.local.yaml of the factory folder. Then run "factory item doc" again with that file.');
    expectUntouched(repo, START);
  });

  it.each([
    ['a path above the factory folder', '../outside.md'],
    ['an absolute path', '/etc/passwd'],
    ['a folder', 'docs'],
    ['a file that is not there', 'docs/none.md'],
    ['a file over the size limit', 'docs/big.md'],
  ])('refuses %s with exit 2 and changes no file', async (_name, path) => {
    const repo = await withDoc();
    repo.deps.seed(join(HOME, 'docs/big.md'), 'x'.repeat(10_485_761));
    expect(exitOf(await run(repo, { words: ['doc', 'B-1', path] }))).toBe(2);
    expectUntouched(repo, START);
  });

  it('refuses an id that is no item with exit 2', async () => {
    const repo = await withDoc();
    expect(exitOf(await run(repo, { words: ['doc', 'B-9', DOC] }))).toBe(2);
    expectUntouched(repo, START);
  });

  it('refuses a hosted tracker kind with exit 4 and changes no file', async () => {
    const config = sampleConfigWithBoard();
    const hosted: FactoryConfig = { ...config, core: { ...config.core, tracker: { kind: 'github', items: 'acme/items', decisions: 'acme/decisions', watch_interval: '5m' } } };
    const repo = await withDoc(START, hosted);
    expect(exitOf(await run(repo, { words: ['doc', 'B-1', DOC] }))).toBe(4);
    expectUntouched(repo, START);
  });
});

const NOTE_WRITES = [
  { what: 'note', options: (text: string, id = 'B-1'): Partial<ItemOptions> => ({ words: ['note', id, text] }), argv: (text: string) => ['note', 'B-1', text], retry: 'factory item note B-1 TEXT' },
  { what: 'reason', options: (text: string, id = 'B-1'): Partial<ItemOptions> => ({ words: ['close', id], reason: text }), argv: (text: string) => ['close', 'B-1', '--reason', text], retry: 'factory item close B-1 --reason TEXT' },
] as const;

const beforeLock = (repo: BoardRepo, lockCalls: string[]): BoardRepo => ({
  ...repo,
  deps: withFsWatch(repo.deps, (method, path) => {
    if (path === join(LOCKS, `${stateLock.name}${stateLock.lock.suffix}`)) lockCalls.push(method);
  }),
});

describe('item note and close with a reason', () => {
  it.each(['open', 'done'])('notes an item in state %s and returns only the new note', async (status) => {
    const prior = { text: 'Work started', at: '2030-01-01T00:00:00.000Z' };
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { status, notes: [prior] })], TRACKS) });
    const note = { text: 'Work can continue', at: repo.deps.now().toISOString() };
    const result = await run(repo, { words: ['note', 'B-1', '  Work can continue  '], json: true });
    expect(result).toMatchObject({ ok: true, value: { lines: [{ text: 'Noted B-1: Item B-1' }] } });
    expect(valueOf(result).json).toEqual({ schema: 'factory.item/v1', action: 'note', item: {
      id: 'B-1', title: 'Item B-1', status, stage: null, track: null, epic: null, stages: null, docs: [],
      issues: [], result: null, unreadable: [],
    }, note });
    expect(itemIn(repo, 'B-1')['notes']).toEqual([prior, note]);
    expect(repo.commits).toEqual([{ message: 'chore: note item B-1: Work can continue', staged: [fileNames.board] }]);
  });

  it('stores the reason but gives the same text and JSON as a plain close', async () => {
    const repo = await boardNode({ board: START });
    const plain = await boardNode({ board: START });
    const close = { words: ['close', 'B-1'] };
    const result = await run(repo, { ...close, reason: '  Work is complete  ' });
    expect(result).toEqual(await run(plain, close));
    expect(itemIn(repo, 'B-1')).toMatchObject({ status: 'done', notes: [{ text: 'Work is complete', at: repo.deps.now().toISOString() }] });
    expect(repo.commits).toEqual([{ message: 'chore: close item B-1: Work is complete', staged: [fileNames.board] }]);
  });

  it('closes an item with a bad note list without a reason and writes nothing on the second close', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { notes: false })]) });
    const close = { words: ['close', 'B-1'] };
    expect(await textOf(repo, close)).toBe('Closed B-1: Item B-1\n');
    expect(await textOf(repo, close)).toBe('Closed B-1: Item B-1\n');
    expect(itemIn(repo, 'B-1')).toMatchObject({ status: 'done', notes: false });
    expect(repo.commits).toEqual([{ message: 'chore: close item B-1', staged: [fileNames.board] }]);
  });

  describe.each(NOTE_WRITES)('the $what text', ({ what, options, argv, retry }) => {
    it.each([
      ['empty text', '', 'is empty'],
      ['blank text', '   ', 'is empty'],
      ['a line break', '\nWork started', 'is not one line'],
      ['a control character', 'Work started\t', 'is not one line'],
      ['a direction mark', 'Work started\u202e', 'is not one line'],
      ['a line separator', 'Work started\u2028', 'is not one line'],
      ['a paragraph separator', 'Work started\u2029', 'is not one line'],
      ['a hidden character', '\ufeffWork started', 'holds a character that the screen does not show'],
      ['text over the cap', 'x'.repeat(boardTextLimits.maxNoteChars + 1), 'is longer than 500 characters'],
    ])('refuses %s before the lock', async (_name, text, message) => {
      const lockCalls: string[] = [];
      const repo = beforeLock(await boardNode({ board: START }), lockCalls);
      const result = await run(repo, options(text));
      expect(result).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining(`the ${what} ${message}`) } });
      expect(lockCalls).toEqual([]);
      expectUntouched(repo, START);
    });

    it('stores the full text at the length limit', async () => {
      const repo = await boardNode({ board: START });
      const text = 'x'.repeat(boardTextLimits.maxNoteChars);
      expect((await run(repo, options(text))).ok).toBe(true);
      expect(itemIn(repo, 'B-1')['notes']).toEqual([{ text, at: repo.deps.now().toISOString() }]);
    });

    it.each(['on', 'off'])('refuses the owner prefix without an echo or a lock when all guards are %s', async (state) => {
      const repo = await boardNode({ board: START });
      const sample = sampleConfigWithBoard();
      const display = 'Test $& (Owner)';
      const prefix = '[From {owner}, by {node}, at {date}] ';
      const config = { ...sample, core: { ...sample.core, owner: { ...sample.core.owner, display, prefix } } };
      const off = state === 'on' ? [] : guardsFor(config.entry).filter((guard) => !guard.fixed).map((guard) => guard.id);
      seedGuardedHome(repo.deps, HOME, { off, config });
      const lockCalls: string[] = [];
      const sink = captureSink();
      const text = `Private: [From ${display}, by any node, at any date] `;
      const code = await runCli(['item', '--home', HOME, ...argv(text)], beforeLock(repo, lockCalls).deps, sink);
      expect(code).toBe(2);
      expect(sink.errors.join('')).toContain(`the ${what} must not include the owner prefix`);
      expect(sink.errors.join('')).toContain('Run "factory item --help".');
      expect(sink.errors.join('')).not.toContain('Private:');
      expect(lockCalls).toEqual([]);
      expectUntouched(repo, START);
    });

    it.each(guardStatesOf(guardIds.secrets))('checks a full commit id when secrets is %s', async (_state, setup, on) => {
      const repo = await boardNode({ board: START });
      seedGuardedHome(repo.deps, HOME, { ...setup, config: sampleConfigWithBoard() });
      const text = 'a1b2c3d4e5'.repeat(4);
      const lockCalls: string[] = [];
      const sink = captureSink();
      const code = await runCli(['item', '--home', HOME, ...argv(text)], beforeLock(repo, lockCalls).deps, sink);
      expect(code, sink.errors.join('')).toBe(on ? 4 : 0);
      if (on) {
        expect(sink.errors.join('')).toContain('the note or close reason looks like a token');
        expect(sink.errors.join('')).toContain(`Remove the token from the text. Then run "${retry}" again.`);
        expect(sink.errors.join('')).not.toContain(text.slice(0, 7));
        expect(lockCalls).toEqual([]);
        expectUntouched(repo, START);
      } else {
        expect(itemIn(repo, 'B-1')['notes']).toEqual([{ text, at: repo.deps.now().toISOString() }]);
        expect(repo.commits).toHaveLength(1);
      }
    });

    it('refuses a bad stored note list and does not change the board', async () => {
      const board = boardText([itemRecord('B-1', { notes: false })]);
      const repo = await boardNode({ board });
      const result = await run(repo, options('Work started'));
      expect(result).toMatchObject({ ok: false, error: {
        kind: 'failure', message: expect.stringContaining('board.json: the "notes" of B-1'), hint: expect.stringContaining('Check the item in board.json'),
      } });
      expectUntouched(repo, board);
    });
  });
});

describe('item close with a result', () => {
  it('shows both plain close and a close with result flags in the help', async () => {
    const sink = captureSink();
    expect(await runCli(['item', '--help'], (await boardNode()).deps, sink)).toBe(0);
    const help = sink.out.join('');
    expect(help).toContain('factory item close ID [--reason TEXT] [--home DIR]');
    expect(help).toContain('[--result KIND] [--ref REF] [--result-version V] [--at TIME] [--text TEXT]');
  });

  const close = (repo: BoardRepo, ...args: string[]) => {
    const sink = captureSink();
    return runCli(['item', '--home', HOME, 'close', 'B-1', ...args], repo.deps, sink).then((code) => ({ code, err: sink.errors.join('') }));
  };

  it('stores all result parts and the reason in one commit, then replaces only the version', async () => {
    const repo = await boardNode({ board: START });
    const first = await close(repo, '--result', 'shipped', '--ref', 'work-42', '--result-version', 'v1',
      '--at', '2030-01-01T00:00:00Z', '--text', 'Published docs', '--reason', 'Work is complete');
    expect(first).toEqual({ code: 0, err: '' });
    const expected = { kind: 'shipped', ref: 'work-42', version: 'v1', at: '2030-01-01T00:00:00.000Z', text: 'Published docs' };
    const saved = itemIn(repo, 'B-1');
    expect(saved).toMatchObject({ status: 'done', result: expected, notes: [{ text: 'Work is complete' }] });
    expect(Object.keys(z.record(z.string(), z.unknown()).parse(saved['result']))).toEqual(['kind', 'ref', 'version', 'at', 'text']);
    expect(repo.commits).toEqual([{ message: 'chore: close item B-1', staged: ['board.json'] }]);
    expect(await close(repo, '--result-version', 'v2')).toEqual({ code: 0, err: '' });
    expect(itemIn(repo, 'B-1')['result']).toEqual({ ...expected, version: 'v2' });
    expect(repo.commits).toHaveLength(2);
  });

  it.each([
    ['--result', 'two kinds', 'the result kind must be a token'],
    ['--at', '2030-01-01T00:00:00+00:00', 'the result time must be a UTC time with Z'],
    ['--text', 'x'.repeat(501), 'the result text is longer than 500 characters'],
  ])('refuses a bad %s without a write', async (flag, value, message) => {
    const repo = await boardNode({ board: START });
    const args = flag === '--result' ? [flag, value] : ['--result', 'shipped', flag, value];
    const result = await close(repo, ...args);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expectUntouched(repo, START);
  });

  it('requires a kind on the first result of a closed item, and still refuses a reason', async () => {
    const board = boardText([itemRecord('B-1', { status: 'done' })]);
    const repo = await boardNode({ board });
    expect(await close(repo, '--result-version', 'v1')).toMatchObject({ code: 2, err: expect.stringContaining('needs --result KIND') });
    expect(await close(repo, '--reason', 'Work is complete')).toMatchObject({ code: 2, err: expect.stringContaining('is closed already') });
    expectUntouched(repo, board);
  });
});

describe('item issue flags', () => {
  it('stores repeated issue flags in order on add and update', async () => {
    const repo = await boardNode({ board: START });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'add', '--title', 'New', '--field', 'priority=P1', '--issue', '#12', '--issue', '.repo#2'], repo.deps, sink)).toBe(0);
    expect(itemIn(repo, 'B-2')['issues']).toEqual(['#12', '.repo#2']);
    expect(await runCli(['item', '--home', HOME, 'update', 'B-2', '--remove-issue', '#12', '--issue', 'Org/Repo#3', '--issue', '#4'], repo.deps, sink)).toBe(0);
    expect(itemIn(repo, 'B-2')['issues']).toEqual(['.repo#2', 'Org/Repo#3', '#4']);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([['board.json'], ['board.json']]);
  });

  it.each(['#01', '#1234567890', 'Repo12', '..#12', `${'a'.repeat(40)}/Repo#12`])('refuses the bad issue form %s', async (ref) => {
    const repo = await boardNode({ board: START });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'update', 'B-1', '--issue', ref], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('an issue reference must look like');
    expectUntouched(repo, START);
  });

  it('refuses a new issue on a full list', async () => {
    const board = boardText([itemRecord('B-1', { issues: Array.from({ length: 20 }, (_, i) => `#${i + 1}`) })]);
    const repo = await boardNode({ board });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'update', 'B-1', '--issue', '#21'], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('an item can hold at most 20 issues');
    expectUntouched(repo, board);
  });
});

describe('item: the keys of the item in the JSON', () => {
  const STAGES = ['ticket', 'review'];

  const itemIn = (output: CommandOutput): Record<string, unknown> => {
    const item = output.json['item'];
    if (typeof item !== 'object' || item === null) throw new Error('expected an item object in the JSON');
    return Object.fromEntries(Object.entries(item));
  };

  /** The item object of the JSON that `item close B-1` prints, for a board whose first item holds the given keys. */
  const jsonItemOf = async (extra: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'ticket', ...extra })], TRACKS) });
    return itemIn(valueOf(await run(repo, { words: ['close', 'B-1'] })));
  };

  it('adds the epic, the stage copy and the docs after the old keys, and keeps the old keys as they were', async () => {
    const repo = await boardNode({ board: START });
    const item = itemIn(valueOf(await run(repo, { words: ['add'], title: 'New', fields: ['priority=P1'] })));
    expect(Object.keys(item)).toEqual(['id', 'title', 'status', 'stage', 'track', 'epic', 'stages', 'docs', 'issues', 'result', 'unreadable']);
    expect(item).toMatchObject({ id: 'B-2', title: 'New', status: 'open', stage: softwareBoard.stages?.[0], track: null });
    expect(item['epic']).toBeNull();
    expect(item['stages']).toEqual(softwareBoard.stages);
    expect(item['docs']).toEqual([]);
  });

  it('gives no epic, no stage copy and no docs for an item from before the keys', async () => {
    expect(await jsonItemOf({})).toMatchObject({ epic: null, stages: null, docs: [], issues: [], result: null, unreadable: [] });
    expect(await jsonItemOf({ issues: 'bad list', result: ['bad result'] })).toMatchObject({
      issues: [], result: null, unreadable: ['issues', 'result'],
    });
  });

  it('gives the stored epic, the stored stage copy and the stored docs', async () => {
    const item = await jsonItemOf({ epic: 'Launch', stages: STAGES, docs: ['docs/a.md', 'docs/b.md'] });
    expect(item).toMatchObject({ epic: 'Launch', stages: STAGES, docs: ['docs/a.md', 'docs/b.md'] });
  });

  it('keeps out of the docs each stored entry that the name check refuses or that is not text, and keeps the order of the rest', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const docs = ['docs/a.md', '../outside.md', 'docs/.hidden/b.md', `docs/c${bidi}.md`, 7, '', '/etc/passwd', fileNames.localConfig.toUpperCase(), 'docs/d.md'];
    expect((await jsonItemOf({ docs }))['docs']).toEqual(['docs/a.md', 'docs/d.md']);
  });

  it.each([
    ['an epic that is not text', { epic: 7 }, { epic: null }],
    ['a stage copy that is not a list', { stages: 'ticket' }, { stages: null }],
    ['a stage copy with an entry that is not text', { stages: ['ticket', 4] }, { stages: null }],
    ['a list of docs that is not a list', { docs: 'docs/a.md' }, { docs: [] }],
  ])('reads %s as no value', async (_name, extra, expected) => {
    expect(await jsonItemOf(extra)).toMatchObject(expected);
  });
});

describe('item list: the JSON', () => {
  const listJson = async (repo: BoardRepo, query: Partial<ItemOptions> = {}) =>
    valueOf(await run(repo, { words: ['list'], json: true, ...query })).json;

  it('gives an empty list document for an empty board', async () => {
    expect(await listJson(await boardNode())).toEqual({ schema: 'factory.item-list/v1', all: false, track: null, items: [], epic: null, parent: null });
  });

  it('gives only the list keys and the declared item fields, in order', async () => {
    const stageAt = '2026-10-10T12:00:00.123Z';
    const board = boardText([
      itemRecord('B-1', {
        stage: 'ticket', [boardKeys.stageAt]: stageAt, epic: 'Launch', track: 'core', priority: 'P1', lane: false, type: 7,
        release: true, retired: 'old field', text: 'Item details', stages: ['ticket'],
      }),
      itemRecord('B-2', { type: 'bug' }),
      itemRecord('B-3', { extra: 'not declared', docs: ['docs/plan.md'], notes: [{ text: 'A note', at: stageAt }] }),
    ], TRACKS);
    const repo = await boardNode({ board });
    const json = await listJson(repo);
    expect(Object.keys(json)).toEqual(['schema', 'all', 'track', 'items', 'epic', 'parent']);
    expect(json).toEqual({
      schema: 'factory.item-list/v1', all: false, track: null,
      items: [
        { id: 'B-1', title: 'Item B-1', stage: 'ticket', stageAt, status: 'open', epic: 'Launch', track: 'core', fields: { priority: 'P1', lane: false }, docs: [], issues: [], result: null, unreadable: [] },
        { id: 'B-2', title: 'Item B-2', stage: null, stageAt: null, status: 'open', epic: null, track: null, fields: { type: 'bug' }, docs: [], issues: [], result: null, unreadable: [] },
        { id: 'B-3', title: 'Item B-3', stage: null, stageAt: null, status: 'open', epic: null, track: null, fields: {}, docs: ['docs/plan.md'], issues: [], result: null, unreadable: [] },
      ], epic: null, parent: null,
    });
    const rows = json['items'];
    if (!Array.isArray(rows)) throw new Error('expected an array of items');
    for (const row of rows) expect(Object.keys(row)).toEqual(['id', 'title', 'stage', 'stageAt', 'status', 'epic', 'track', 'fields', 'docs', 'issues', 'result', 'unreadable']);
  });

  it('keeps every item and gives empty fields when the setup has no board block', async () => {
    const repo = await boardNode({
      board: boardText([
        itemRecord('B-1', { track: 'missing', priority: 'P1', [boardKeys.stageAt]: 'not a time' }),
        itemRecord('B-2'),
        itemRecord('B-3', { status: 'done' }),
      ], TRACKS),
      config: sampleConfig(),
    });
    const json = await listJson(repo);
    expect(json['all']).toBe(false);
    expect(json['items']).toEqual([
      { id: 'B-1', title: 'Item B-1', stage: null, stageAt: null, status: 'open', epic: null, track: 'missing', fields: {}, docs: [], issues: [], result: null, unreadable: [] },
      { id: 'B-2', title: 'Item B-2', stage: null, stageAt: null, status: 'open', epic: null, track: null, fields: {}, docs: [], issues: [], result: null, unreadable: [] },
      { id: 'B-3', title: 'Item B-3', stage: null, stageAt: null, status: 'done', epic: null, track: null, fields: {}, docs: [], issues: [], result: null, unreadable: [] },
    ]);
  });

  it.each([
    { all: false, track: undefined, ids: ['B-5', 'B-4', 'B-2', 'B-1'] },
    { all: true, track: undefined, ids: ['B-5', 'B-4', 'B-3', 'B-2', 'B-1', 'B-6'] },
    { all: false, track: 'core', ids: ['B-4', 'B-2'] },
    { all: true, track: 'core', ids: ['B-4', 'B-3', 'B-2'] },
  ])('keeps board order with all=$all and track=$track', async ({ all, track, ids }) => {
    const board = boardText([
      itemRecord('B-5', { track: 'docs' }),
      itemRecord('B-4', { track: 'core' }),
      itemRecord('B-3', { track: 'core', status: 'done' }),
      itemRecord('B-2', { track: 'core' }),
      itemRecord('B-1', { track: 'docs' }),
      itemRecord('B-6', { track: 'docs', status: 'done' }),
    ], TRACKS);
    const json = await listJson(await boardNode({ board }), { all, track });
    expect(json).toMatchObject({ all, track: track ?? null, items: ids.map((id) => (id === 'B-3' ? { id, status: 'done' } : { id })) });
  });

  it('keeps all 501 rows in board order', async () => {
    const count = 501;
    const ids = Array.from({ length: count }, (_, at) => `B-${count - at}`);
    const board = boardText(ids.map((id) => itemRecord(id, { track: 'core' })), TRACKS);
    const json = await listJson(await boardNode({ board }), { track: 'core' });
    expect(json['items']).toMatchObject(ids.map((id) => ({ id })));
  });
});

describe('item: text from the board file prints as one clean line', () => {
  it('prints a stored title with a line break and a bidi mark as one clean line', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const board = boardText([itemRecord('B-1', { title: `Two\nlines${bidi} here`, stage: 'ticket' })], []);
    const repo = await boardNode({ board });
    const text = await textOf(repo, { words: ['close', 'B-1'] });
    expect(text.trimEnd().split('\n')).toEqual(['Closed B-1: Two lines here']);
    expect(text).not.toContain(bidi);
  });
});

describe('item with a hosted tracker kind', () => {
  const hosted = (): FactoryConfig => {
    const config = sampleConfigWithBoard();
    return { ...config, core: { ...config.core, tracker: { kind: 'github', items: 'acme/items', decisions: 'acme/decisions', watch_interval: '5m' } } };
  };

  it('refuses a write with exit 4 and one line, names the command to run again, and writes nothing', async () => {
    const repo = await boardNode({ board: START, config: hosted() });
    const error = errorOf(await run(repo, { words: ['close', 'B-1'] }));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('FAC-M3 (provider plugin)');
    expect(error.message).not.toContain('\n');
    expect(error.hint).toContain(commandText(commands.item));
    expectUntouched(repo, START);
  });

  describe.each(NOTE_WRITES)('the $what text', ({ options }) => {
    it.each([
      ['valid text', 'Work stopped'],
      ['a line break', 'Work\nstopped'],
      ['the owner prefix', "[From Test Owner, typed by this node at the owner's explicit instruction, today]"],
      ['a full commit id', 'a1b2c3d4e5'.repeat(4)],
    ])('refuses the hosted kind before the checks of %s', async (_name, text) => {
      const lockCalls: string[] = [];
      const repo = beforeLock(await boardNode({ board: START, config: hosted() }), lockCalls);
      const result = await run(repo, options(text));
      expect(result).toMatchObject({ ok: false, error: {
        kind: 'safety', message: expect.stringContaining('FAC-M3 (provider plugin)'),
        hint: 'Set the tracker kind to local in the config, then run "factory item" again.',
      } });
      expect(lockCalls).toEqual([]);
      expectUntouched(repo, START);
    });

    it('refuses a bad id before it checks the hosted kind', async () => {
      const repo = await boardNode({ board: START, config: hosted() });
      expect(await run(repo, options('Work stopped', 'b-1'))).toEqual({ ok: false, error: {
        kind: 'usage', message: '"b-1" is not an item id; an item id looks like B-12',
      } });
      expectUntouched(repo, START);
    });
  });

  it.each([
    ['a valid rank', { words: ['rank', 'B-1'], last: true }],
    ['a rank with an id that is not an item id', { words: ['rank', 'b-1'], last: true }],
    ['a rank after an id that is not an item id', { words: ['rank', 'B-1'], after: 'b-2' }],
  ] as const)('refuses %s with exit 4 before any check of the ids, and writes nothing', async (_name, overrides) => {
    const repo = await boardNode({ board: START, config: hosted() });
    const error = errorOf(await run(repo, overrides));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('FAC-M3 (provider plugin)');
    expectUntouched(repo, START);
  });

  it('lists the local board with a hosted kind, and exits 0', async () => {
    const repo = await boardNode({ board: START, config: hosted() });
    expect(await textOf(repo, { words: ['list'] })).toContain('1 item in 2 tracks');
  });
});

// The merge record, the worker field guard and the release of a worker.

const MERGE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const WORKER = 'alpha';
const MERGE_LINK = { ...APPROVAL_LINK, ref: '12', head: HEAD_SHA };
const MERGE_RELAY = approvalRelay(APPROVAL_ID, approvalOptions.go, MERGE_LINK);
const STORE_PATH = join('/state', program, fileNames.ownerDecisions);
const waitingOf = (...items: ReturnType<typeof approvalRequest>[]): string => JSON.stringify({ intro: '', groups: [], items });
const logOf = (...rows: Record<string, unknown>[]): string => JSON.stringify({ rows });

/** What `gh pr view --json` gives for PR 12 of the sample project, merged into main from the branch of the worker. */
const goodPr = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
  number: 12,
  state: 'MERGED',
  mergedAt: '2026-11-12T10:00:00Z',
  mergeCommit: { oid: MERGE_SHA },
  headRefName: branchOf(WORKER),
  headRefOid: HEAD_SHA,
  baseRefName: 'main',
  isCrossRepository: false,
  url: 'https://github.com/acme/web/pull/12',
  ...change,
});

const MERGE_BOARD = boardText(
  [itemRecord('B-1', { status: 'doing', stage: 'review', lane: WORKER }), itemRecord('B-2', { stage: 'ticket' }), itemRecord('B-3', { stage: 'ticket' })],
  TRACKS,
  [
    { name: 'Alone', items: ['B-1'] },
    { name: 'Pair', items: ['B-1', 'B-2'] },
  ],
);

interface Gh {
  /** The deps of the command: the fake gh answers the calls of `gh`. */
  readonly deps: FakeDeps;
  /** The argument list of each call of `gh`, in order. */
  readonly calls: (readonly string[])[];
}

/** A copy of the deps whose calls of `gh` go to the handler. The handler is the only place where a test names the answer of gh. */
const withGh = (deps: FakeDeps, handler: RunHandler): Gh => {
  const calls: (readonly string[])[] = [];
  const run: FakeDeps['run'] = async (command, args, options) => {
    if (command !== toolNames.gh) return deps.run(command, args, options);
    calls.push(args);
    return handler({ command, args, cwd: options?.cwd });
  };
  return { deps: { ...deps, run }, calls };
};

const answering = (pr: Record<string, unknown>): RunHandler => () => exited(0, JSON.stringify(pr));

const itemsOf = (repo: BoardRepo): Record<string, unknown>[] =>
  (JSON.parse(repo.textOf(fileNames.board) ?? '{}') as { items: Record<string, unknown>[] }).items;

const itemIn = (repo: BoardRepo, id: string): Record<string, unknown> => itemsOf(repo).find((item) => item.id === id) ?? {};

const queueItemsOf = (repo: BoardRepo): (readonly string[])[] =>
  (JSON.parse(repo.textOf(fileNames.board) ?? '{}') as Record<string, { items: string[] }[]>)[softwareQueueKey]?.map((row) => row.items) ?? [];

const recordWorker = async (repo: BoardRepo, project = 'web'): Promise<void> => {
  const written = await writeWorkerRecord(repo.deps, HOME, { id: WORKER, project, workCopy: workCopyOf(HOME, project, WORKER), branch: branchOf(WORKER) });
  if (!written.ok) throw new Error(written.error.message);
};

const withProject = (change: Record<string, unknown>): FactoryConfig => {
  const config = sampleConfigWithBoard();
  return { ...config, recipe: { ...config.recipe, projects: config.recipe.projects.map((project) => ({ ...project, ...change })) } };
};

interface MergeWorld {
  readonly repo: BoardRepo;
  readonly gh: Gh;
}

interface MergeSetup extends Pick<BoardNodeOptions, 'board' | 'config' | 'waiting' | 'decisionLog'> {
  /** The answer of gh. Default: the good PR. */
  readonly answer?: RunHandler;
  /** False: the worker has no record. */
  readonly record?: boolean;
}

const mergeWorld = async ({ record = true, answer = answering(goodPr()), ...setup }: MergeSetup = {}): Promise<MergeWorld> => {
  const repo = await boardNode({ board: MERGE_BOARD, decisionLog: logOf(MERGE_RELAY), ...setup });
  if (record) await recordWorker(repo);
  return { repo, gh: withGh(repo.deps, answer) };
};

const runMerge = (world: MergeWorld, overrides: Partial<ItemOptions> = {}, registry: RecipeRegistry = recipes): Promise<CliResult<CommandOutput>> =>
  runItem(world.gh.deps, { ...BASE, words: ['record', 'B-1'], ref: '12', ...overrides }, registry);

describe('item record with the software recipe: the record of a merge', () => {
  it('records the stage, the closed state and the PR head in one commit of the board file, and takes the item out of the queue', async () => {
    const world = await mergeWorld();
    const text = outputOf(await runMerge(world));
    expect(text.trimEnd().split('\n')).toEqual([`Recorded B-1: PR 12, merge commit ${MERGE_SHA}`]);
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', status: 'done', [boardKeys.mergedPrHead]: HEAD_SHA, lane: WORKER });
    expect(queueItemsOf(world.repo)).toEqual([['B-2']]);
    expect(world.repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it('keeps the merge commit out of the board and records the head sha of the PR', async () => {
    const world = await mergeWorld();
    valueOf(await runMerge(world));
    expect(world.repo.textOf(fileNames.board)).not.toContain(MERGE_SHA);
  });

  it('only reads the PR: every call of gh is a view of the PR in the repo of the project, and the number comes after the end of the flags', async () => {
    const world = await mergeWorld();
    valueOf(await runMerge(world));
    expect(world.gh.calls).toHaveLength(1);
    const [args] = world.gh.calls;
    expect(args?.slice(0, 2)).toEqual(['pr', 'view']);
    expect(args).toContain(`${mergeCheck.host}/acme/web`);
    expect(args?.slice(-2)).toEqual([mergeCheck.words.endOfFlags, '12']);
  });

  it('says that a merge is recorded already, and makes no second commit, on a rerun', async () => {
    const world = await mergeWorld();
    valueOf(await runMerge(world));
    const again = outputOf(await runMerge(world));
    expect(again.trimEnd().split('\n')).toEqual([`B-1: PR 12, merge commit ${MERGE_SHA} already recorded`]);
    expect(world.repo.commits).toHaveLength(1);
  });

  it('records the merge of an item that names no worker, when the project is given, and does not test the head branch', async () => {
    const board = boardText([itemRecord('B-1', { status: 'doing', stage: 'review' })], TRACKS);
    const world = await mergeWorld({ board, record: false, answer: answering(goodPr({ headRefName: 'any-branch' })) });
    valueOf(await runMerge(world, { project: 'web' }));
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', status: 'done' });
  });

  it('records the merge of an item whose worker has no record any more, when the project is given', async () => {
    const world = await mergeWorld({ record: false });
    valueOf(await runMerge(world, { project: 'web' }));
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', [boardKeys.mergedPrHead]: HEAD_SHA });
  });

  it('takes the project from the record of the worker, and accepts the same project as a flag', async () => {
    const world = await mergeWorld();
    valueOf(await runMerge(world, { project: 'web' }));
    expect(world.repo.commits).toHaveLength(1);
  });

  it('prints the document for the JSON flag', async () => {
    const world = await mergeWorld();
    const output = valueOf(await runMerge(world, { json: true }));
    expect(output.json).toEqual({
      schema: 'factory.item/v1',
      action: 'record',
      id: 'B-1',
      stage: 'merged',
      ref: '12',
      head: HEAD_SHA,
      summary: `PR 12, merge commit ${MERGE_SHA}`,
      changed: true,
    });
  });

  it('keeps the record JSON form when the item has issues and a result', async () => {
    const issues = ['#12', '.repo#2'];
    const result = { kind: 'shipped', version: 'v1' };
    const world = await mergeWorld();
    const items = itemsOf(world.repo).map((item) => item.id === 'B-1' ? { ...item, issues, result } : item);
    const board = boardText(items, TRACKS, [{ name: 'Alone', items: ['B-1'] }, { name: 'Pair', items: ['B-1', 'B-2'] }]);
    world.repo.deps.seed(BOARD_PATH, board);
    expect(valueOf(await runMerge(world, { json: true })).json).toEqual({
      schema: 'factory.item/v1', action: 'record', id: 'B-1', stage: 'merged', ref: '12', head: HEAD_SHA,
      summary: `PR 12, merge commit ${MERGE_SHA}`, changed: true,
    });
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ issues, result });
    expect(world.repo.commits).toHaveLength(1);
  });
});

describe.each(FOLDER_ORIGINS)('item record: the guard pr-rules in %s', (_folder, origin) => {
  const OFF: GuardedSetup = { off: [softwareGuardIds.prRules] };

  /** The merge world on a node whose local file holds each guard of the setup off, with the owner record unless it has none. */
  const guardedWorld = async (setup: GuardedSetup, answer: RunHandler, config: FactoryConfig = sampleConfigWithBoard()): Promise<MergeWorld> => {
    const off = setup.off ?? [];
    const guarded = withGuardsOff(config, off);
    const world = await mergeWorld({ config: guarded, answer });
    registerRoot(world.repo.deps, HOME, guarded.core.node.id, [], origin);
    if (setup.record !== false) world.repo.deps.seed(GUARD_STORE, guardStoreText(guarded.core.node.id, HOME, off, world.repo.deps.now()));
    return world;
  };

  /** One run of `item record` as a person types it. */
  const recordLine = async (world: MergeWorld, id = 'B-1'): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
    const sink = captureSink();
    const code = await runCli(['item', 'record', id, '--ref', '12', '--home', HOME], world.gh.deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it.each(guardStatesOf(softwareGuardIds.prRules))('records an open PR with no merge commit only while the guard counts as off: %s', async (_state, setup, on) => {
    const world = await guardedWorld(setup, answering(goodPr({ state: 'OPEN', mergedAt: null, mergeCommit: null })));
    const result = await recordLine(world);
    expect(result.code, result.err).toBe(on ? 1 : 0);
    expect(itemIn(world.repo, 'B-1')).toMatchObject(on ? { stage: 'review' } : { stage: 'merged', [boardKeys.mergedPrHead]: HEAD_SHA });
    expect(result.out.includes('Recorded B-1: PR 12, no merge commit')).toBe(!on);
    expect(result.out.includes(`The guard ${softwareGuardIds.prRules} is off`)).toBe(!on);
  });

  it.each(guardStatesOf(softwareGuardIds.prRules))('records a PR that merged into another base branch only while the guard counts as off: %s', async (_state, setup, on) => {
    const world = await guardedWorld(setup, answering(goodPr({ baseRefName: 'release' })));
    const result = await recordLine(world);
    expect(result.code, result.err).toBe(on ? 1 : 0);
    expect(itemIn(world.repo, 'B-1').stage).toBe(on ? 'review' : 'merged');
  });

  it.each(guardStatesOf(softwareGuardIds.prRules))('stops before the PR read when the setup has no closed state: %s', async (_state, setup) => {
    const { closed: _closed, ...noClosed } = sampleBoard();
    const world = await guardedWorld(setup, answering(goodPr()), sampleConfigWithBoard(noClosed));
    const result = await recordLine(world);
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain('the setup names no closed state');
    expect(world.gh.calls).toHaveLength(0);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  describe('with the guard off and its owner record', () => {
    it.each([
      ['a PR from another repo', { isCrossRepository: true }],
      ['a url of another repo', { url: 'https://github.com/other/web/pull/12' }],
      ['another PR number', { number: 13 }],
      ['a PR from another head branch', { headRefName: 'other-branch' }],
      ['a merge commit that is not a full sha', { mergeCommit: { oid: 'abc123' } }],
    ])('still refuses %s with exit 1, because the record must close only the item of the PR', async (_name, change) => {
      const world = await guardedWorld(OFF, answering(goodPr(change)));
      const result = await recordLine(world);
      expect(result.code, result.err).toBe(1);
      expectUntouched(world.repo, MERGE_BOARD);
    });

    it('still refuses an item that is not on the board with exit 2 and runs no gh, because the record changes only a known item', async () => {
      const world = await guardedWorld(OFF, answering(goodPr()));
      const result = await recordLine(world, 'B-9');
      expect(result.code, result.err).toBe(2);
      expect(world.gh.calls).toEqual([]);
      expectUntouched(world.repo, MERGE_BOARD);
    });
  });
});

describe('item record: linked approval', () => {
  const withMergeApprovalOff = async (waiting?: string): Promise<MergeWorld> => {
    const base = sampleConfigWithBoard();
    const config: FactoryConfig = { ...base, core: { ...base.core, guards: { 'approval-merge': 'off' } } };
    const world = await mergeWorld({ config, decisionLog: logOf(), ...(waiting === undefined ? {} : { waiting }) });
    valueOf(await recordGuards({ ...world.repo.deps, stdinIsTTY: true, stdoutIsTTY: true }, {
      root: HOME, node: config.core.node.id, change: [{ guard: { id: 'approval-merge', fixed: false }, value: 'off' }],
    }));
    return world;
  };

  it('records a merge with no linked request when the merge approval guard is off', async () => {
    const world = await withMergeApprovalOff();
    expect(await runMerge(world)).toMatchObject({ ok: true });
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', [boardKeys.mergedPrHead]: HEAD_SHA });
  });

  it('refuses an open linked request when the merge approval guard is off', async () => {
    const world = await withMergeApprovalOff(waitingOf(approvalRequest('D-2', MERGE_LINK)));
    expect(await runMerge(world)).toMatchObject({ ok: false, error: { kind: 'failure', message: 'request "D-2" is still open' } });
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  const missingApproval = {
    ok: false, error: {
      kind: 'failure',
      message: 'there is no linked approval request',
      hint: `Add a linked request with "${commandText(commandLines.requestAdd)}" and the current head of the reference. `
        + `Answer it with "${commandText(commands.decide)}", or relay a new go with "${commandText(commandLines.requestClose)} --relayed".`,
    },
  };

  it('requires a linked approval when only the config turns the merge approval guard off', async () => {
    const base = sampleConfigWithBoard();
    const config: FactoryConfig = { ...base, core: { ...base.core, guards: { 'approval-merge': 'off' } } };
    const world = await mergeWorld({ config, decisionLog: logOf() });
    expect(await runMerge(world)).toMatchObject(missingApproval);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  describe.each(FOLDER_ORIGINS)('in %s', (_folder, origin) => {
    it('requires a linked approval when only the proof finds that the factory list names another node id', async () => {
      const off = ['approval-merge'];
      const config = withGuardsOff(sampleConfigWithBoard(), off);
      const world = await mergeWorld({ config, decisionLog: logOf() });
      registerRoot(world.repo.deps, HOME, OTHER_NODE_ID, [], origin);
      world.repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, world.repo.deps.now()));
      const sink = captureSink();
      const code = await runCli(['item', 'record', 'B-1', '--ref', '12', '--home', HOME], withFirstConfigReadFault(world.gh.deps, HOME), sink);
      expect(code, sink.errors.join('')).toBe(1);
      expect(sink.errors.join('')).toContain(missingApproval.error.message);
      expect(world.gh.calls).toEqual([]);
      expectUntouched(world.repo, MERGE_BOARD);
    });
  });

  describe.each(FOLDER_ORIGINS)('the guard owner-go in %s', (_folder, origin) => {
    /** The merge world on a node whose local file holds each guard of the setup off, with the owner record unless it has none. */
    const guardedWorld = async (setup: GuardedSetup, waiting?: string): Promise<MergeWorld> => {
      const off = setup.off ?? [];
      const config = withGuardsOff(sampleConfigWithBoard(), off);
      const world = await mergeWorld({ config, decisionLog: logOf(), ...(waiting === undefined ? {} : { waiting }) });
      registerRoot(world.repo.deps, HOME, config.core.node.id, [], origin);
      if (setup.record !== false) world.repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, world.repo.deps.now()));
      return world;
    };

    /** One run of `item record B-1 --ref 12` as a person types it. */
    const recordLine = async (world: MergeWorld): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
      const sink = captureSink();
      const code = await runCli(['item', 'record', 'B-1', '--ref', '12', '--home', HOME], world.gh.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };

    it.each(guardStatesOf(guardIds.ownerGo))('records a merge with no linked approval in owner mode only while the guard counts as off: %s', async (_state, setup, on) => {
      const world = await guardedWorld(setup);
      const result = await recordLine(world);
      expect(result.code, result.err).toBe(on ? 1 : 0);
      expect(itemIn(world.repo, 'B-1').stage).toBe(on ? 'review' : 'merged');
      expect(result.out.includes('did not check the linked approval requests')).toBe(!on);
    });

    it.each(guardStatesOf(guardIds.ownerGo))('records a merge while a linked request is still open only while the guard counts as off: %s', async (_state, setup, on) => {
      const world = await guardedWorld(setup, waitingOf(approvalRequest('D-2', MERGE_LINK)));
      const result = await recordLine(world);
      expect(result.code, result.err).toBe(on ? 1 : 0);
      expect(result.err.includes('request "D-2" is still open')).toBe(on);
      expect(itemIn(world.repo, 'B-1').stage).toBe(on ? 'review' : 'merged');
    });
  });

  it('requires a linked approval after it accepts the project and before it calls gh', async () => {
    const world = await mergeWorld({ decisionLog: logOf(), record: false });
    expect(await runMerge(world, { project: 'web' })).toMatchObject(missingApproval);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('accepts a settled owner answer with a matching store record', async () => {
    const { row, record } = approvalAnswer(approvalRequest(APPROVAL_ID, MERGE_LINK));
    const world = await mergeWorld({ decisionLog: logOf(row) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [record] }));
    expect(await runMerge(world)).toMatchObject({ ok: true });
    expect(world.repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it('exits 1 when the request hash does not match the store', async () => {
    const { row, record } = approvalAnswer(approvalRequest(APPROVAL_ID, MERGE_LINK));
    const world = await mergeWorld({ decisionLog: logOf(row) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [{ ...record, hash: '0'.repeat(64) }] }));

    const sink = captureSink();
    const code = await runCli(['item', 'record', MERGE_LINK.item, '--ref', MERGE_LINK.ref, '--home', HOME], world.gh.deps, sink);
    expect(code).toBe(1);
    expect(sink.errors.join('')).toContain(`request "${APPROVAL_ID}" has no settled approval`);
    expect(sink.errors.join('')).toContain('Add a linked request');
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  const ownerStop = approvalAnswer(approvalRequest('D-2', MERGE_LINK), approvalOptions.stop);
  const relayAfterStop = approvalRelay('D-3', approvalOptions.go, MERGE_LINK);
  const stopRefusal = {
    ok: false, error: {
      kind: 'failure',
      message: 'the owner answered stop on request "D-2"',
      hint: `Add a new linked approval request for the same reference and head. The owner must use "${commandText(commands.decide)}" to save an approve answer in the owner store.`,
    },
  };

  it('refuses a relayed approve after an owner stop for the same link', async () => {
    const world = await mergeWorld({ decisionLog: logOf(ownerStop.row, relayAfterStop) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [ownerStop.record] }));

    expect(await runMerge(world)).toEqual(stopRefusal);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('checks for an owner stop again after gh returns', async () => {
    const world = await mergeWorld();
    const gh = withGh(world.repo.deps, () => {
      world.repo.deps.seed(LOG_PATH, logOf(MERGE_RELAY, ownerStop.row, relayAfterStop));
      world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [ownerStop.record] }));
      return exited(0, JSON.stringify(goodPr()));
    });

    expect(await runMerge({ ...world, gh })).toEqual(stopRefusal);
    expect(gh.calls).toHaveLength(1);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('lets a later owner approve clear a stop in log order', async () => {
    const go = approvalAnswer(approvalRequest('D-4', MERGE_LINK));
    const lastRelay = approvalRelay('D-5', approvalOptions.go, MERGE_LINK);
    const world = await mergeWorld({ decisionLog: logOf(ownerStop.row, relayAfterStop, { ...go.row, date: '2029-01-02' }, lastRelay) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [{ ...go.record, at: '2029-01-02T03:04:05.678Z' }, ownerStop.record] }));

    expect(await runMerge(world)).toMatchObject({ ok: true });
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', [boardKeys.mergedPrHead]: HEAD_SHA });
  });

  it('keeps a stop when the owner approve comes first in the log', async () => {
    const earlierGo = approvalAnswer(approvalRequest(APPROVAL_ID, MERGE_LINK));
    const world = await mergeWorld({ decisionLog: logOf({ ...earlierGo.row, date: '2031-01-02' }, ownerStop.row, relayAfterStop) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [ownerStop.record, { ...earlierGo.record, at: '2031-01-02T03:04:05.678Z' }] }));

    expect(await runMerge(world)).toEqual(stopRefusal);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('does not let an owner approve with a request hash mismatch clear a stop', async () => {
    const go = approvalAnswer(approvalRequest('D-4', MERGE_LINK));
    const world = await mergeWorld({ decisionLog: logOf(ownerStop.row, go.row, relayAfterStop) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [ownerStop.record, { ...go.record, hash: '0'.repeat(64) }] }));

    expect(await runMerge(world)).toEqual(stopRefusal);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it.each([{ ref: '13' }, { head: 'c'.repeat(40) }])('does not block a relayed approve with an owner stop for another reference or head: %j', async (other) => {
    const stop = approvalAnswer(approvalRequest('D-2', { ...MERGE_LINK, ...other }), approvalOptions.stop);
    const world = await mergeWorld({ decisionLog: logOf(stop.row, relayAfterStop) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [stop.record] }));

    expect(await runMerge(world)).toMatchObject({ ok: true });
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', [boardKeys.mergedPrHead]: HEAD_SHA });
  });

  it.each([{ ref: '13' }, { head: 'c'.repeat(40) }])('refuses a settled approval for another reference or head: %j', async (mismatch) => {
    const world = await mergeWorld({ decisionLog: logOf({ ...MERGE_RELAY, ...mismatch }) });
    expect(await runMerge(world)).toMatchObject({ ok: false, error: { kind: 'failure', message: `request "${APPROVAL_ID}" does not match the reference and head` } });
    expect(world.gh.calls).toHaveLength(1);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('checks for an open request again after gh returns', async () => {
    const world = await mergeWorld();
    const gh = withGh(world.repo.deps, () => {
      world.repo.deps.seed(WAITING_PATH, waitingOf(approvalRequest('D-2', MERGE_LINK)));
      return exited(0, JSON.stringify(goodPr()));
    });
    expect(await runMerge({ ...world, gh })).toMatchObject({ ok: false, error: { kind: 'failure', message: 'request "D-2" is still open' } });
    expect(gh.calls).toHaveLength(1);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  const storeFault = {
    kind: 'failure', message: `cannot read the owner store for request "${APPROVAL_ID}"`,
    hint: `Run "${commandText(commands.doctor)}" for diagnostics. Check the state path. Restore access to the owner store.`,
  };
  const doctorHint = `Run "${commandText(commands.doctor)}" to check the board files.`;

  it('refuses a linked approval when the owner store has no path', async () => {
    const world = await mergeWorld({ record: false });
    const board = localBoardOf({ ...world.repo.deps, env: {} }, HOME, sampleConfigWithBoard(), commands.item);
    expect(await board.checkApproval(MERGE_LINK.item, { point: MERGE_LINK.point, mode: 'owner' }, MERGE_LINK.ref)).toMatchObject({
      ok: false, error: storeFault,
    });
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('asks for a new linked request when the owner store has no record of the answer', async () => {
    const { row } = approvalAnswer(approvalRequest(APPROVAL_ID, MERGE_LINK));
    const world = await mergeWorld({ decisionLog: logOf(row) });
    world.repo.deps.seed(STORE_PATH, JSON.stringify({ schema: 1, records: [] }));
    expect(await runMerge(world)).toMatchObject({
      ok: false, error: {
        kind: 'failure', message: `request "${APPROVAL_ID}" has no settled approval`, hint: expect.stringContaining('Add a linked request'),
      },
    });
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it.each([
    ['waiting file', WAITING_PATH, expect.stringContaining(fileNames.waiting), doctorHint],
    ['decision log', LOG_PATH, expect.stringContaining(fileNames.decisionLog), doctorHint],
    ['owner store', STORE_PATH, storeFault.message, storeFault.hint],
  ])('exits 1 when the %s becomes invalid during the gh call', async (_name, path, message, hint) => {
    const world = await mergeWorld();
    const gh = withGh(world.repo.deps, () => {
      world.repo.deps.seed(path, JSON.stringify({ 'Private request text': true }));
      return exited(0, JSON.stringify(goodPr()));
    });
    const error = errorOf(await runMerge({ ...world, gh }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error).toMatchObject({ message, hint });
    expect(JSON.stringify(error)).not.toContain('Private request text');
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('refuses an already recorded item when a linked request opens', async () => {
    const world = await mergeWorld();
    valueOf(await runMerge(world));
    const written = world.repo.textOf(fileNames.board);
    world.repo.deps.seed(WAITING_PATH, waitingOf(approvalRequest('D-2', MERGE_LINK)));
    expect(await runMerge(world)).toMatchObject({ ok: false, error: { kind: 'failure', message: 'request "D-2" is still open' } });
    expect(world.gh.calls).toHaveLength(1);
    expect(world.repo.commits).toHaveLength(1);
    expect(world.repo.textOf(fileNames.board)).toBe(written);
  });

  const delegatedConfig = (): FactoryConfig => {
    const base = sampleConfigWithBoard();
    return { ...base, core: { ...base.core, approval: { ...base.core.approval, [MERGE_LINK.point]: 'delegated' } } };
  };

  it.each([false, true])('requires a matching delegation record to skip settled approval: %s', async (backed) => {
    const world = await mergeWorld({ config: delegatedConfig(), decisionLog: logOf() });
    if (backed) valueOf(await recordDelegation({ ...world.repo.deps, stdinIsTTY: true }, { root: HOME, node: 'demo', point: MERGE_LINK.point, mode: 'delegated' }));
    expect(await runMerge(world)).toMatchObject({ ok: backed });
    expect(world.gh.calls).toHaveLength(backed ? 1 : 0);
  });

  it('refuses an open linked request in effective delegated mode', async () => {
    const world = await mergeWorld({ config: delegatedConfig(), waiting: waitingOf(approvalRequest('D-2', MERGE_LINK)) });
    valueOf(await recordDelegation({ ...world.repo.deps, stdinIsTTY: true }, { root: HOME, node: 'demo', point: MERGE_LINK.point, mode: 'delegated' }));
    expect(await runMerge(world)).toMatchObject({ ok: false, error: { kind: 'failure', message: 'request "D-2" is still open' } });
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });
});

describe('item record with the software recipe: the check fails closed', () => {
  const FAULTS: readonly (readonly [string, Partial<MergeSetup>, string])[] = [
    ['gh is not installed', { answer: () => missingProgram(toolNames.gh) }, 'gh could not read PR 12'],
    ['gh exits with an error', { answer: () => exited(1, '', 'not signed in') }, 'gh could not read PR 12'],
    ['the answer of gh is not a PR record', { answer: () => exited(0, 'not json') }, 'not a PR record'],
    ['the PR is not merged', { answer: answering(goodPr({ state: 'OPEN', mergedAt: null, mergeCommit: null })) }, 'the PR is not merged'],
    ['gh gives another PR', { answer: answering(goodPr({ number: 13 })) }, 'gh gave another PR'],
    ['the PR merged into another base branch', { answer: answering(goodPr({ baseRefName: 'release' })) }, 'another base branch'],
    ['the PR comes from another repo', { answer: answering(goodPr({ isCrossRepository: true })) }, 'comes from another repo'],
    ['the PR comes from the branch of another worker', { answer: answering(goodPr({ headRefName: branchOf('beta') })) }, 'another head branch'],
  ];

  it.each(FAULTS)('exits 1 and writes nothing when %s', async (_name, setup, reason) => {
    const world = await mergeWorld(setup);
    const error = errorOf(await runMerge(world));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(reason);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('exits 1 for a project URL that is not on GitHub, and does not run gh', async () => {
    const world = await mergeWorld({ config: withProject({ url: 'https://gitlab.com/acme/web.git' }) });
    const error = errorOf(await runMerge(world));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('exits 1 for a project with no URL, and does not run gh', async () => {
    const world = await mergeWorld({ config: withProject({ url: undefined }) });
    expect(exitOf(await runMerge(world))).toBe(1);
    expect(world.gh.calls).toEqual([]);
  });

  it('exits 1 for a worker field that does not hold text, and does not run gh', async () => {
    const board = boardText([itemRecord('B-1', { status: 'doing', stage: 'review', lane: 7 })], TRACKS);
    const world = await mergeWorld({ board });
    const error = errorOf(await runMerge(world));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('does not hold text');
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, board);
  });

  it('exits 1 for a record of the worker that is not valid, and does not run gh', async () => {
    const world = await mergeWorld({ record: false });
    world.repo.deps.seed(`${LAYOUT.workersDir}/${WORKER}/${fileNames.workerRecord}`, '{"schema":"nothing"}');
    const error = errorOf(await runMerge(world, { project: 'web' }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('is not valid');
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it.each(['0', '012', '-1', '1.5', '1e3', ' 12', '12abc', '1234567890', 'abc'])(
    'exits 2 for the PR number %j before any call of gh, any read of the board file and any read of a worker record',
    async (ref) => {
      const world = await mergeWorld();
      const touched: string[] = [];
      const watched = withFsWatch(world.gh.deps, (method, path) => touched.push(`${method} ${path}`));
      const error = errorOf(await runItem(watched, { ...BASE, words: ['record', 'B-1'], ref }, recipes));
      expect(exitCodeOf[error.kind]).toBe(2);
      expect(error.message).toContain('--ref: must be a whole number');
      expect(world.gh.calls).toEqual([]);
      expect(touched.filter((path) => path.includes(BOARD_PATH) || path.includes(LAYOUT.workersDir))).toEqual([]);
      expectUntouched(world.repo, MERGE_BOARD);
    },
  );

  it('keeps the refusal of item move --stage merged', async () => {
    const world = await mergeWorld();
    const error = errorOf(await runItem(world.gh.deps, { ...BASE, words: ['move', 'B-1'], stage: 'merged' }, recipes));
    expect(exitCodeOf[error.kind]).toBe(2);
    expectUntouched(world.repo, MERGE_BOARD);
  });
});

describe('item record with the software recipe: an item with no worker that names former workers', () => {
  const boardOf = (extra: Record<string, unknown>): string =>
    boardText([itemRecord('B-1', { status: 'doing', stage: 'review', ...extra })], TRACKS);

  const recordFrom = (extra: Record<string, unknown>, headBranch: string) =>
    mergeWorld({ board: boardOf(extra), record: false, answer: answering(goodPr({ headRefName: headBranch })) });

  it('records a PR that comes from the branch of any one of the former workers', async () => {
    const world = await recordFrom({ unassigned_from: [WORKER, 'beta'] }, branchOf('beta'));
    valueOf(await runMerge(world, { project: 'web' }));
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', status: 'done', [boardKeys.mergedPrHead]: HEAD_SHA });
  });

  it('exits 1 and writes nothing for a PR from a branch that no former worker has', async () => {
    const board = boardOf({ unassigned_from: [WORKER] });
    const world = await mergeWorld({ board, record: false, answer: answering(goodPr({ headRefName: 'any-branch' })) });
    const error = errorOf(await runMerge(world, { project: 'web' }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('another head branch');
    expectUntouched(world.repo, board);
  });

  it.each([
    ['a stored value that is not a list', 'alpha', 'is not a list of text'],
    ['a list with a value that is not text', [WORKER, 7], 'is not a list of text'],
    ['a list of names that are not worker ids', ['Not A Worker Id', ''], 'none has a branch to test'],
  ])('exits 1, runs no gh and writes nothing for %s', async (_name, former, reason) => {
    const board = boardOf({ unassigned_from: former });
    const world = await mergeWorld({ board, record: false });
    const error = errorOf(await runMerge(world, { project: 'web' }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(reason);
    expect(error.hint).toContain(commandText(commandLines.itemRecord));
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, board);
  });

  it('keeps the branch test off when the list of former workers is empty, as for an item that never had a worker', async () => {
    const world = await recordFrom({ unassigned_from: [] }, 'any-branch');
    valueOf(await runMerge(world, { project: 'web' }));
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', status: 'done' });
  });

  it('tests the branch of the worker, not the branches of the former workers, when the item has a worker again', async () => {
    const board = boardOf({ lane: 'beta', unassigned_from: [WORKER] });
    const world = await mergeWorld({ board, record: false, answer: answering(goodPr({ headRefName: branchOf(WORKER) })) });
    const error = errorOf(await runMerge(world, { project: 'web' }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('another head branch');
    expectUntouched(world.repo, board);
  });
});

describe('item record with the software recipe: the local checks come before any call of gh', () => {
  const REFUSED: readonly (readonly [string, Partial<MergeSetup>, Partial<ItemOptions>, number])[] = [
    ['an item that is not on the board', {}, { words: ['record', 'B-9'] }, 2],
    ['an id that is not an item id', {}, { words: ['record', 'not-an-id'] }, 2],
    ['a setup with no board block', { config: sampleConfig() }, {}, 2],
    ['a project that the config does not list', { record: false }, { project: 'nope' }, 2],
    ['a project that is not the project of the worker', {}, { project: 'other' }, 2],
  ];

  it.each(REFUSED)('stops for %s and runs no gh', async (_name, setup, overrides, code) => {
    const world = await mergeWorld(setup);
    const error = errorOf(await runMerge(world, overrides));
    expect(exitCodeOf[error.kind]).toBe(code);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('stops for a recipe that does not list the stage of its check and runs no gh', async () => {
    const world = await mergeWorld();
    const bare: RecipeRegistry = [{ ...recipes[0], board: { ...recipes[0].board, stages: ['ticket', 'review'] } }];
    expect(exitOf(await runMerge(world, {}, bare))).toBe(2);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('stops for a hosted tracker kind with exit 4 and runs no gh', async () => {
    const config = sampleConfigWithBoard();
    const hosted: FactoryConfig = { ...config, core: { ...config.core, tracker: { kind: 'github', items: 'acme/items', decisions: 'acme/decisions', watch_interval: '5m' } } };
    const world = await mergeWorld({ config: hosted });
    const approvalPaths = [WAITING_PATH, LOG_PATH, STORE_PATH];
    const touched: string[] = [];
    const deps = withFsWatch(world.gh.deps, (_method, path) => {
      if (approvalPaths.includes(path)) touched.push(path);
    });
    expect(exitOf(await runMerge({ ...world, gh: { ...world.gh, deps } }))).toBe(4);
    expect(touched).toEqual([]);
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });

  it('needs the project flag for an item that names no worker with a record, and runs no gh', async () => {
    const world = await mergeWorld({ record: false });
    const error = errorOf(await runMerge(world));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('--project');
    expect(world.gh.calls).toEqual([]);
  });
});

describe('item update: the worker field of an item that has a worker', () => {
  const BOARD = boardText([itemRecord('B-1', { status: 'doing', stage: 'review', lane: WORKER }), itemRecord('B-2')], TRACKS);

  it('refuses a new worker value with exit 2, names the item and the remedy, and changes nothing', async () => {
    const repo = await boardNode({ board: BOARD });
    const error = errorOf(await run(repo, { words: ['update', 'B-1'], fields: ['lane=beta'] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('B-1');
    expect(error.hint).toContain(`${commandText(commands.item)} unassign B-1`);
    expectUntouched(repo, BOARD);
  });

  it('refuses a clear of the worker field with exit 2 and the remedy, and changes nothing', async () => {
    const repo = await boardNode({ board: BOARD });
    const error = errorOf(await run(repo, { words: ['update', 'B-1'], fields: ['lane='] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.hint).toContain(`${commandText(commands.item)} unassign B-1`);
    expectUntouched(repo, BOARD);
  });

  it('still refuses a clear of the worker field of an item with no worker value, and changes nothing', async () => {
    const repo = await boardNode({ board: BOARD });
    const error = errorOf(await run(repo, { words: ['update', 'B-2'], fields: ['lane='] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('the field lane takes a token');
    expectUntouched(repo, BOARD);
  });

  it('makes no change, and no commit, for a patch with the same worker value', async () => {
    const repo = await boardNode({ board: BOARD });
    expect((await run(repo, { words: ['update', 'B-1'], fields: [`lane=${WORKER}`] })).ok).toBe(true);
    expectUntouched(repo, BOARD);
  });

  it('still gives a worker to an item with no worker value', async () => {
    const repo = await boardNode({ board: BOARD });
    valueOf(await run(repo, { words: ['update', 'B-2'], fields: ['lane=beta'] }));
    expect(itemIn(repo, 'B-2')).toMatchObject({ lane: 'beta' });
    expect(repo.commits).toHaveLength(1);
  });

  it('still lets item add set a worker value', async () => {
    const repo = await boardNode({ board: BOARD });
    valueOf(await run(repo, { words: ['add'], title: 'New', fields: ['priority=P1', 'lane=beta'] }));
    expect(itemIn(repo, 'B-3')).toMatchObject({ lane: 'beta' });
  });
});

describe('item unassign: take the worker off an item', () => {
  const BOARD = boardText([itemRecord('B-1', { status: 'doing', stage: 'review', lane: WORKER }), itemRecord('B-2')], TRACKS);

  const unassign = (deps: FakeDeps, id = 'B-1'): Promise<CliResult<CommandOutput>> => runItem(deps, { ...BASE, words: ['unassign', id] }, recipes);

  it('deletes the worker key, keeps the stage and the state, marks the former worker, and makes one commit of the board file', async () => {
    const repo = await boardNode({ board: BOARD });
    const text = outputOf(await unassign(inPane(repo.deps, '%0')));
    expect(text).toContain('B-1');
    expect(text).toContain(WORKER);
    const item = itemIn(repo, 'B-1');
    expect(item).not.toHaveProperty('lane');
    expect(item).toMatchObject({ status: 'doing', stage: 'review', [boardKeys.unassignedFrom]: [WORKER] });
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it('exits 2 for an item with no worker, and changes nothing', async () => {
    const repo = await boardNode({ board: BOARD });
    expect(exitOf(await unassign(inPane(repo.deps, '%0'), 'B-2'))).toBe(2);
    expectUntouched(repo, BOARD);
  });

  it('exits 2 for a caller outside tmux, and reads no board file', async () => {
    const repo = await boardNode({ board: BOARD });
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    expect(exitOf(await unassign(watched))).toBe(2);
    expect(touched.filter((path) => path.includes(BOARD_PATH))).toEqual([]);
    expectUntouched(repo, BOARD);
  });

  it('exits 2 for a caller in a pane that is not the pane of the coordinator, and changes nothing', async () => {
    const repo = await boardNode({ board: BOARD });
    const error = errorOf(await unassign(inPane(repo.deps, '%1')));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.hint).toContain(`${commandText(commands.item)} unassign B-1`);
    expectUntouched(repo, BOARD);
  });

  it('exits 2 for an id that is not an item id, before the caller rule runs a tmux call', async () => {
    const repo = await boardNode({ board: BOARD });
    const tmuxCalls: (readonly string[])[] = [];
    expect(exitOf(await unassign(inPane(repo.deps, '%0', tmuxCalls), 'x\ny'))).toBe(2);
    expect(tmuxCalls).toEqual([]);
    expectUntouched(repo, BOARD);
  });
});

describe('item record with the software recipe: the base branch of a project that names none', () => {
  /** A registry whose recipe lets a project leave out its default branch, which the software recipe does not. */
  const loose: RecipeRegistry = [
    {
      ...recipes[0],
      schema: z.object({
        id: z.string(),
        variant: z.string(),
        projects: z.array(z.looseObject({ id: z.string(), path: z.string(), url: z.string().optional() })),
      }),
    },
  ];

  it('exits 1 and runs no gh when neither the config nor the clone gives a default branch', async () => {
    const withoutBranch = Object.fromEntries(Object.entries(sampleConfigWithBoard().recipe.projects[0] ?? {}).filter(([key]) => key !== 'default_branch'));
    const config = sampleConfigWithBoard();
    const world = await mergeWorld({ config: { ...config, recipe: { ...config.recipe, projects: [{ ...withoutBranch, id: 'web', path: 'web' }] } } });
    const error = errorOf(await runMerge(world, {}, loose));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('names no default branch');
    expect(world.gh.calls).toEqual([]);
    expectUntouched(world.repo, MERGE_BOARD);
  });
});

describe('item record: the record check belongs to the recipe of the node', () => {
  const PROOF_BOARD = boardText([itemRecord('B-1', { status: 'doing', stage: 'proof' })], []).replace('"merge"', `"${publishBoard.queueKey}"`);
  const PROOF_LOG = logOf(approvalRelay(APPROVAL_ID, approvalOptions.go, { ...APPROVAL_LINK, point: 'publish', ref: '7', head: 'proof-1' }));

  const publishConfig = (): FactoryConfig => {
    const base = sampleConfigWithBoard();
    return {
      ...base,
      core: { ...base.core, approval: { publish: 'owner', send: 'owner' } },
      recipe: { id: publishRecipe.id, variant: 'plain', projects: [{ id: 'web', path: 'web' }] },
      entry: publishRecipe,
    };
  };

  const checkCalls: RecordCheckInput[] = [];
  const parseCalls: string[] = [];

  /** The record check of the publishing recipe: it reads no GitHub, and it keeps the head `proof-1`. */
  const proofCheck = (verdict: 'pass' | 'fail' = 'pass'): RecordCheck => ({
    stage: 'approved',
    point: 'publish',
    summary: 'record a signed proof',
    refHelp: 'the number of the proof',
    parseRef: (text) => {
      parseCalls.push(text);
      return /^[0-9]+$/.test(text) ? ok(text) : usageError('the reference must be a number');
    },
    parseHead: (text) => (text === 'proof-1' ? ok(text) : usageError('the head must name the signed proof')),
    check: async (_deps, input) => {
      checkCalls.push(input);
      return verdict === 'pass'
        ? ok({ stage: 'approved', ref: input.ref, head: 'proof-1', summary: `proof ${input.ref} signed` } as CheckedRecord)
        : failure('the proof is not signed');
    },
  });

  const registryWith = (check: RecordCheck): RecipeRegistry => [{ ...publishRecipe, recordCheck: check }];

  const recording = (overrides: Partial<ItemOptions> = {}): Partial<ItemOptions> => ({ words: ['record', 'B-1'], ref: '7', project: 'web', ...overrides });

  it('is a usage error with no write for a recipe that has no record check', async () => {
    const repo = await boardNode({ board: PROOF_BOARD, config: publishConfig(), decisionLog: PROOF_LOG });
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    const error = errorOf(await runItem(watched, { ...BASE, ...recording() }, publishRegistry));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(publishRecipe.id);
    expect(error.message).toContain('has no check');
    expect(touched.filter((path) => path.includes(BOARD_PATH))).toEqual([]);
    expectUntouched(repo, PROOF_BOARD);
  });

  it('writes the stage and the head that the check of the recipe gives, with the output line of the check, and calls no gh', async () => {
    const repo = await boardNode({ board: PROOF_BOARD, config: publishConfig(), decisionLog: PROOF_LOG });
    const gh = withGh(repo.deps, () => failure('no gh in this recipe'));
    checkCalls.length = 0;
    const text = plainText(valueOf(await runItem(gh.deps, { ...BASE, ...recording() }, registryWith(proofCheck()))));
    expect(text.trimEnd().split('\n')).toEqual(['Recorded B-1: proof 7 signed']);
    expect(itemIn(repo, 'B-1')).toMatchObject({ stage: 'approved', status: 'done', [boardKeys.mergedPrHead]: 'proof-1' });
    expect(repo.commits).toHaveLength(1);
    expect(repo.commits[0]?.message).toContain('approved');
    expect(repo.commits[0]?.message).toContain('proof 7 signed');
    expect(checkCalls).toHaveLength(1);
    expect(checkCalls[0]).toMatchObject({ ref: '7', project: { id: 'web' }, cloneDir: join(HOME, 'web'), branches: undefined });
    expect(gh.calls).toEqual([]);
  });

  it('reruns with no second commit and says that the record is made already', async () => {
    const repo = await boardNode({ board: PROOF_BOARD, config: publishConfig(), decisionLog: PROOF_LOG });
    const registry = registryWith(proofCheck());
    valueOf(await runItem(repo.deps, { ...BASE, ...recording() }, registry));
    const again = plainText(valueOf(await runItem(repo.deps, { ...BASE, ...recording() }, registry)));
    expect(again.trimEnd().split('\n')).toEqual(['B-1: proof 7 signed already recorded']);
    expect(repo.commits).toHaveLength(1);
  });

  it('exits 1 with no write when the check fails', async () => {
    const repo = await boardNode({ board: PROOF_BOARD, config: publishConfig(), decisionLog: PROOF_LOG });
    const error = errorOf(await runItem(repo.deps, { ...BASE, ...recording() }, registryWith(proofCheck('fail'))));
    expect(exitCodeOf[error.kind]).toBe(1);
    expectUntouched(repo, PROOF_BOARD);
  });

  it('exits 2 for a reference that the recipe refuses, before the item is read and before the check runs', async () => {
    const repo = await boardNode({ board: PROOF_BOARD, config: publishConfig(), decisionLog: PROOF_LOG });
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    checkCalls.length = 0;
    parseCalls.length = 0;
    const error = errorOf(await runItem(watched, { ...BASE, ...recording({ ref: 'not-a-number' }) }, registryWith(proofCheck())));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(parseCalls).toEqual(['not-a-number']);
    expect(checkCalls).toEqual([]);
    expect(touched.filter((path) => path.includes(BOARD_PATH))).toEqual([]);
    expectUntouched(repo, PROOF_BOARD);
  });

  it('exits 2 with no write when the recipe does not list the stage of its check', async () => {
    const repo = await boardNode({ board: PROOF_BOARD, config: publishConfig(), decisionLog: PROOF_LOG });
    checkCalls.length = 0;
    const error = errorOf(await runItem(repo.deps, { ...BASE, ...recording() }, registryWith({ ...proofCheck(), stage: 'unlisted' })));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(checkCalls).toEqual([]);
    expectUntouched(repo, PROOF_BOARD);
  });
});

describe('item: the time of the last stage change', () => {
  const STAGE_AT = '2029-12-31T23:59:59.999Z';
  const timeOf = (repo: BoardRepo): string => repo.deps.now().toISOString();

  it('stores the time of the add with the first stage of a new item', async () => {
    const repo = await boardNode({ board: START });
    const at = timeOf(repo);
    valueOf(await run(repo, { words: ['add'], title: 'New', fields: ['priority=P1'] }));
    expect(itemIn(repo, 'B-2')).toMatchObject({ stage: 'ticket', [boardKeys.stageAt]: at });
  });

  it('stores the time of the move when item move changes the stage, and keeps it when the stage stays', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'ticket', [boardKeys.stageAt]: STAGE_AT })], TRACKS) });
    repo.deps.advance(5_000);
    const at = timeOf(repo);
    valueOf(await run(repo, { words: ['move', 'B-1'], stage: 'building' }));
    expect(itemIn(repo, 'B-1')).toMatchObject({ stage: 'building', [boardKeys.stageAt]: at });
    repo.deps.advance(5_000);
    valueOf(await run(repo, { words: ['move', 'B-1'], stage: 'building' }));
    expect(itemIn(repo, 'B-1')[boardKeys.stageAt]).toBe(at);
    expect(repo.commits).toHaveLength(1);
  });

  it('keeps the stored time when item move or item close changes the state', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'ticket', [boardKeys.stageAt]: STAGE_AT })], TRACKS) });
    repo.deps.advance(5_000);
    valueOf(await run(repo, { words: ['move', 'B-1'], state: 'doing' }));
    valueOf(await run(repo, { words: ['close', 'B-1'] }));
    expect(itemIn(repo, 'B-1')[boardKeys.stageAt]).toBe(STAGE_AT);
  });

  it('stores the time of the record when item record changes the stage', async () => {
    const world = await mergeWorld();
    const at = timeOf(world.repo);
    valueOf(await runMerge(world));
    expect(itemIn(world.repo, 'B-1')).toMatchObject({ stage: 'merged', [boardKeys.stageAt]: at });
  });
});

describe('item: the links, the paths and the sizes of a change', () => {
  const DOC = 'docs/design.md';
  const runOn = async (deps: Deps, words: readonly string[]): Promise<{ readonly code: number; readonly err: string }> => {
    const sink = captureSink();
    const code = await runCli([...words, '--home', HOME], deps, sink);
    return { code, err: sink.errors.join('') };
  };

  it.each([
    ['a path above the factory folder', '../outside.md'],
    ['a path with a backslash', 'docs\\design.md'],
    ['a file over the size limit', 'docs/big.md'],
  ])('item doc refuses %s with exit 2', async (_name, path) => {
    const repo = await boardNode({ board: START });
    repo.deps.seed(join(HOME, 'docs/big.md'), 'x'.repeat(10_485_761));
    expect((await runOn(repo.deps, ['item', 'doc', 'B-1', path])).code).toBe(2);
    expectUntouched(repo, START);
  });

  it('item doc refuses the local config and a dot part in a doc folder', async () => {
    const base = sampleConfigWithBoard();
    const repo = await boardNode({ board: START, config: { ...base, core: { ...base.core, doc_folders: { guides: '/exports/guides' } } } });
    for (const path of ['docs/FACTORY.LOCAL.YAML', '.private/notes.md', 'Factory.Local.yaml', 'docs/.private/notes.md']) {
      repo.deps.seed(`/exports/guides/${path}`, '# Notes');
      const result = await runOn(repo.deps, ['item', 'doc', 'B-1', `guides:${path}`]);
      expect(result.code, path).toBe(4);
      expect(result.err).toContain('the doc folder path has a refused part');
      expectUntouched(repo, START);
    }
  });

  it('item doc stops with exit 4 for the local config, because it holds the owner prefix', async () => {
    const repo = await boardNode({ board: START });
    expect((await runOn(repo.deps, ['item', 'doc', 'B-1', fileNames.localConfig])).code).toBe(4);
    expectUntouched(repo, START);
  });

  it('item doc stops with exit 4 for a doc in a linked folder', async () => {
    const repo = await boardNode({ board: START });
    repo.deps.seed(join(HOME, DOC), '# Design\n');
    expect((await runOn(linkAt(repo.deps, join(HOME, 'docs')), ['item', 'doc', 'B-1', DOC])).code).toBe(4);
    expectUntouched(repo, START);
  });

  it('item doc stops with exit 4 for a file that becomes a link before the read', async () => {
    const repo = await boardNode({ board: START });
    const full = join(HOME, DOC);
    repo.deps.seed(full, '# Design\n');
    const fs: Deps['fs'] = {
      ...repo.deps.fs,
      openChecked: async (path, request) => (path === full ? ok({ state: 'link' }) : repo.deps.fs.openChecked(path, request)),
    };
    expect((await runOn({ ...repo.deps, fs }, ['item', 'doc', 'B-1', DOC])).code).toBe(4);
    expectUntouched(repo, START);
  });

  it('item add stops with exit 4 for a board file that is a link', async () => {
    const repo = await boardNode({ board: START });
    expect((await runOn(linkAt(repo.deps, BOARD_PATH), ['item', 'add', '--title', 'New', '--field', 'priority=P1'])).code).toBe(4);
    expect(repo.commits).toEqual([]);
  });

  it('item update stops with exit 1 when the new board text is over the size cap of a board file', async () => {
    const item = (pad: string) => boardText([itemRecord('B-1', { stage: 'ticket', notes: pad })], []);
    const board = item('x'.repeat(maxFileBytes - 8 - Buffer.byteLength(item(''), 'utf8')));
    const repo = await boardNode({ board });
    const result = await runOn(repo.deps, ['item', 'update', 'B-1', '--title', 'A title that makes the board text too large']);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain(String(maxFileBytes));
    expectUntouched(repo, board);
  });

  it('item update refuses an empty worker value with exit 2', async () => {
    const board = boardText([itemRecord('B-1', { stage: 'ticket', lane: 'alpha' })], []);
    const repo = await boardNode({ board });
    expect((await runOn(repo.deps, ['item', 'update', 'B-1', '--field', 'lane='])).code).toBe(2);
    expectUntouched(repo, board);
  });

  it('item move stops with exit 1 and makes no change if the config has a reserved field name', async () => {
    const board = sampleBoard();
    const field = { name: reservedFieldNames[0] ?? '', target: 'item', kind: 'token', required: false } as const;
    const repo = await boardNode({ board: START, config: sampleConfigWithBoard({ ...board, fields: [...(board.fields ?? []), field] }) });
    const result = await runOn(repo.deps, ['item', 'move', 'B-1', '--stage', 'building']);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain('board.fields.4.name');
    expectUntouched(repo, START);
  });
});
