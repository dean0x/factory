import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { withGuards, type Deps } from '../../src/core/deps.js';
import { guardSourceFor } from '../../src/core/guard-source.js';
import { activeMachine, commands, files, guardIds, schemaIds } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { mergedStage } from '../../src/recipes/software/board.js';
import { claimActiveMachine } from '../../src/state/active-machine.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { LAYOUT, type BoardRepo } from '../helpers/board-repo.js';
import { registerRoot } from '../helpers/fake-deps.js';
import { HOME } from '../helpers/guard-fixture.js';
import { FOLDER_ORIGINS, GUARD_STORE, guardStatesOf, guardStoreText, withGuardsOff, type GuardedSetup } from '../helpers/guarded-node.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const WORKER = 'alpha';
const START = boardText([itemRecord('B-1', { stage: 'ticket', lane: WORKER })], []);
const DOC = 'docs/design.md';
const DOT_DOC = 'docs/.hidden/notes.md';
const OTHER_MACHINE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';


/** The sample config with a tracker kind whose board lives at a provider. */
const hostedConfig = (): FactoryConfig => {
  const base = sampleConfigWithBoard();
  return { ...base, core: { ...base.core, tracker: { kind: 'jira', items: 'ACME', decisions: 'ACME-DEC', watch_interval: '5m' } } };
};

/** A board node whose local file holds each guard of the setup off, with the owner record unless the setup has none. */
const nodeOf = async (setup: GuardedSetup, origin: string, board = START, base: FactoryConfig = sampleConfigWithBoard()): Promise<BoardRepo> => {
  const off = setup.off ?? [];
  const config = withGuardsOff(base, off);
  const repo = await boardNode({ board, config });
  registerRoot(repo.deps, HOME, config.core.node.id, [], origin);
  if (setup.record !== false) repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
  return repo;
};

/** One command line of the node, with its exit code and its output. */
const runOn = async (deps: Deps, words: readonly string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
  const sink = captureSink();
  const code = await runCli([...words, '--home', HOME], deps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

/** The docs of the item in the JSON output of an item command. */
const docsIn = (out: string): unknown => (JSON.parse(out) as { readonly item: { readonly docs: unknown } }).item.docs;

describe('flow-only item results', () => {
  const close = ['item', 'close', 'B-1'];

  it.each(guardStatesOf(guardIds.boardEdits))('sets a flow-only kind by hand only when the guard is off: %s', async (_state, setup, on) => {
    const repo = await nodeOf(setup, FOLDER_ORIGINS[0][1]);
    const result = await runOn(repo.deps, [...close, '--result', 'merged']);
    expect(result.code, result.err).toBe(on ? 2 : 0);
    expect(repo.commits).toHaveLength(on ? 0 : 1);
    if (on) {
      expect(result.err).toContain('the result kind merged is set only by');
      expect(repo.textOf('board.json')).toBe(START);
    } else {
      expect(repo.textOf('board.json')).toContain('"kind": "merged"');
    }
  });

  it.each([['a recorded head', { merged_pr_head: 'abcdef1', result: { kind: 'shipped', ref: '12' } }],
    ['a flow-only kind', { result: { kind: 'merged', ref: '12' } }]] as const)('allows only version and text on an item with %s', async (_name, stored) => {
    const board = boardText([itemRecord('B-1', { status: 'done', ...stored })]);
    const repo = await nodeOf({}, FOLDER_ORIGINS[0][1], board);
    for (const [flag, value] of [['--result', 'shipped'], ['--ref', '13'], ['--at', '2030-01-01T00:00:00Z']] as const) {
      const result = await runOn(repo.deps, [...close, flag, value]);
      expect(result.code).toBe(2);
      expect(result.err).toContain('takes only --result-version and --text');
      expect(repo.textOf('board.json')).toBe(board);
      expect(repo.commits).toEqual([]);
    }
    const result = await runOn(repo.deps, [...close, '--result-version', 'v1', '--text', 'Released', '--json']);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ item: { result: { ...stored.result, version: 'v1', text: 'Released' } } });
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses each result flag on an old recorded item and leaves plain close alone', async () => {
    const board = boardText([itemRecord('B-1', { status: 'done', merged_pr_head: 'abcdef1' })]);
    const repo = await nodeOf({}, FOLDER_ORIGINS[0][1], board);
    for (const [flag, value] of [['--result', 'shipped'], ['--ref', '12'], ['--result-version', 'v1'], ['--at', '2030-01-01T00:00:00Z'], ['--text', 'Released']] as const) {
      const result = await runOn(repo.deps, [...close, flag, value]);
      expect(result.code).toBe(2);
      expect(result.err).toContain('records a head but has no result');
      expect(repo.textOf('board.json')).toBe(board);
      expect(repo.commits).toEqual([]);
    }
    expect((await runOn(repo.deps, close)).code).toBe(0);
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });
});

describe('item update with the board guard on or off', () => {
  it.each(guardStatesOf(guardIds.boardEdits))('refuses the owner stage move and a worker clear: %s', async (_state, setup) => {
    const board = boardText([itemRecord('B-1', { stage: 'plan-review', stage_at: '2030-01-01T00:00:00.000Z', lane: WORKER })]);
    const repo = await nodeOf(setup, FOLDER_ORIGINS[0][1], board);
    const move = await runOn(repo.deps, ['item', 'update', 'B-1', '--stage', 'plan-approved']);
    expect(move.code).toBe(4);
    expect(move.err).toContain('needs the stage time pin');
    expect(repo.textOf(files.board)).toBe(board);
    expect(repo.commits).toEqual([]);
    const clear = await runOn(repo.deps, ['item', 'update', 'B-1', '--clear', 'lane']);
    expect(clear.code).toBe(2);
    expect(clear.err).toContain('factory item unassign B-1');
    expect(repo.textOf(files.board)).toBe(board);
    expect(repo.commits).toEqual([]);
  });
});

describe('the guard of board edits', () => {
  describe.each(FOLDER_ORIGINS)('in %s', (_folder, origin) => {
    it.each(guardStatesOf(guardIds.boardEdits))('item move to a stage that only a flow sets stops with exit 2 and no commit only while the guard counts as on: %s', async (_state, setup, on) => {
      const repo = await nodeOf(setup, origin);
      const result = await runOn(repo.deps, ['item', 'move', 'B-1', '--stage', mergedStage]);
      expect(result.code, result.err).toBe(on ? 2 : 0);
      expect(repo.commits).toHaveLength(on ? 0 : 1);
      expect(repo.textOf(files.board)?.includes(`"stage": "${mergedStage}"`)).toBe(!on);
    });

    it.each(guardStatesOf(guardIds.boardEdits))('item update changes the worker of an item that names one only while the guard counts as off: %s', async (_state, setup, on) => {
      const repo = await nodeOf(setup, origin);
      const result = await runOn(repo.deps, ['item', 'update', 'B-1', '--field', 'lane=beta']);
      expect(result.code, result.err).toBe(on ? 2 : 0);
      expect(repo.commits).toHaveLength(on ? 0 : 1);
      expect(repo.textOf(files.board)?.includes('"lane": "beta"')).toBe(!on);
    });

    it.each(guardStatesOf(guardIds.boardEdits))('item doc links a path with a part that starts with a dot only while the guard counts as off: %s', async (_state, setup, on) => {
      const repo = await nodeOf(setup, origin);
      repo.deps.seed(join(HOME, DOT_DOC), '# Notes\n');
      const result = await runOn(repo.deps, ['item', 'doc', 'B-1', DOT_DOC]);
      expect(result.code, result.err).toBe(on ? 4 : 0);
      expect(repo.commits).toHaveLength(on ? 0 : 1);
      expect(repo.textOf(files.board)?.includes(DOT_DOC)).toBe(!on);
    });

    it.each(guardStatesOf(guardIds.boardEdits))('the item view always hides the local config and shows the dot path only while the guard counts as off: %s', async (_state, setup, on) => {
      const docs = [DOT_DOC, files.localConfig, files.localConfig.toUpperCase()];
      const repo = await nodeOf(setup, origin, boardText([itemRecord('B-1', { stage: 'ticket', docs })], []));
      repo.deps.seed(join(HOME, DOC), '# Design\n');
      const result = await runOn(repo.deps, ['item', 'doc', 'B-1', DOC, '--json']);
      expect(result.code, result.err).toBe(0);
      expect(docsIn(result.out)).toEqual(on ? [DOC] : [DOT_DOC, DOC]);
    });

    it.each(guardStatesOf(guardIds.boardEdits))('track add and queue set for a hosted tracker kind write the local files only while the guard counts as off: %s', async (_state, setup, on) => {
      const repo = await nodeOf(setup, origin, START, hostedConfig());
      const track = await runOn(repo.deps, ['track', 'add', 'core', '--name', 'Core']);
      expect(track.code, track.err).toBe(on ? 4 : 0);
      const queue = await runOn(repo.deps, ['queue', 'set', 'Docs', '--item', 'B-1']);
      expect(queue.code, queue.err).toBe(on ? 4 : 0);
      expect(repo.commits).toHaveLength(on ? 0 : 2);
    });

    it.each(guardStatesOf(guardIds.boardEdits))('item note and item close with a reason for a hosted tracker kind write the local board only while the guard counts as off: %s', async (_state, setup, on) => {
      const repo = await nodeOf(setup, origin, START, hostedConfig());
      const note = await runOn(repo.deps, ['item', 'note', 'B-1', 'Work started']);
      const commitsAfterNote = repo.commits.length;
      const close = await runOn(repo.deps, ['item', 'close', 'B-1', '--reason', 'Work is complete']);

      expect([note.code, close.code], `${note.err}${close.err}`).toEqual(on ? [4, 4] : [0, 0]);
      expect(commitsAfterNote).toBe(on ? 0 : 1);
      expect(repo.commits).toHaveLength(on ? 0 : 2);

      if (on) {
        for (const result of [note, close]) {
          expect(result.err).toContain('The jira board is not in this version.');
          expect(result.err).toContain('Set the tracker kind to local in the config, then run "factory item" again.');
        }
      }
    });

    it.each(guardStatesOf(guardIds.boardEdits))('the claim of the active machine warns about another machine only while the guard counts as on, and claims the mark with every value: %s', async (_state, setup, on) => {
      const repo = await nodeOf(setup, origin);
      repo.deps.seed(LAYOUT.activeMachineFile, `${JSON.stringify({ schema: schemaIds.activeMachine, machine: OTHER_MACHINE, at: '2029-12-31T10:00:00.000Z' })}\n`);
      const deps = withGuards(repo.deps, guardSourceFor(repo.deps, HOME, recipes, commands.start));
      const claimed = await claimActiveMachine(deps, HOME);
      expect(claimed).toMatchObject({ ok: true, value: { claimed: true } });
      expect(repo.deps.warned.some((line) => line.includes(OTHER_MACHINE))).toBe(on);
      expect(repo.deps.files.get(LAYOUT.activeMachineFile)?.includes(OTHER_MACHINE)).toBe(false);
      expect(repo.deps.files.get(LAYOUT.activeMachineFile)).toContain(`"${activeMachine.keys.machine}"`);
    });
  });
});
