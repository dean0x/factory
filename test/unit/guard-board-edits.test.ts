import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import type { Deps } from '../../src/core/deps.js';
import { activeMachine, files, schemaIds } from '../../src/names.js';
import { mergedStage } from '../../src/recipes/software/board.js';
import { claimActiveMachine } from '../../src/state/active-machine.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { LAYOUT, type BoardRepo } from '../helpers/board-repo.js';
import { FOLDER_ORIGINS, registerRoot } from '../helpers/fake-deps.js';
import { HOME } from '../helpers/guard-fixture.js';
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

/** A board node with this origin in the factory list. */
const nodeOf = async (origin: string, board = START, config: FactoryConfig = sampleConfigWithBoard()): Promise<BoardRepo> => {
  const repo = await boardNode({ board, config });
  registerRoot(repo.deps, HOME, config.core.node.id, [], origin);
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

  it('refuses to set a flow-only kind by hand', async () => {
    const repo = await nodeOf(FOLDER_ORIGINS[0][1]);
    const result = await runOn(repo.deps, [...close, '--result', 'merged']);
    expect(result.code, result.err).toBe(2);
    expect(repo.commits).toHaveLength(0);
    expect(result.err).toContain('the result kind merged is set only by');
    expect(repo.textOf('board.json')).toBe(START);
  });

  it.each([['a recorded head', { merged_pr_head: 'abcdef1', result: { kind: 'shipped', ref: '12' } }],
    ['a flow-only kind', { result: { kind: 'merged', ref: '12' } }]] as const)('allows only version and text on an item with %s', async (_name, stored) => {
    const board = boardText([itemRecord('B-1', { status: 'done', ...stored })]);
    const repo = await nodeOf(FOLDER_ORIGINS[0][1], board);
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
    const repo = await nodeOf(FOLDER_ORIGINS[0][1], board);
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

describe('item update of a stage and of a worker', () => {
  it('refuses the owner stage move and a worker clear', async () => {
    const board = boardText([itemRecord('B-1', { stage: 'plan-review', stage_at: '2030-01-01T00:00:00.000Z', lane: WORKER })]);
    const repo = await nodeOf(FOLDER_ORIGINS[0][1], board);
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

describe('the checks of board edits', () => {
  describe.each(FOLDER_ORIGINS)('in %s', (_folder, origin) => {
    it('item move to a stage that only a flow sets stops with exit 2 and no commit', async () => {
      const repo = await nodeOf(origin);
      const result = await runOn(repo.deps, ['item', 'move', 'B-1', '--stage', mergedStage]);
      expect(result.code, result.err).toBe(2);
      expect(repo.commits).toHaveLength(0);
      expect(repo.textOf(files.board)?.includes(`"stage": "${mergedStage}"`)).toBe(false);
    });

    it('item update refuses to change the worker of an item that names one', async () => {
      const repo = await nodeOf(origin);
      const result = await runOn(repo.deps, ['item', 'update', 'B-1', '--field', 'lane=beta']);
      expect(result.code, result.err).toBe(2);
      expect(repo.commits).toHaveLength(0);
      expect(repo.textOf(files.board)?.includes('"lane": "beta"')).toBe(false);
    });

    it('item doc refuses a path with a part that starts with a dot', async () => {
      const repo = await nodeOf(origin);
      repo.deps.seed(join(HOME, DOT_DOC), '# Notes\n');
      const result = await runOn(repo.deps, ['item', 'doc', 'B-1', DOT_DOC]);
      expect(result.code, result.err).toBe(4);
      expect(repo.commits).toHaveLength(0);
      expect(repo.textOf(files.board)?.includes(DOT_DOC)).toBe(false);
    });

    it('the item view hides the local config and a dot path', async () => {
      const docs = [DOT_DOC, files.localConfig, files.localConfig.toUpperCase()];
      const repo = await nodeOf(origin, boardText([itemRecord('B-1', { stage: 'ticket', docs })], []));
      repo.deps.seed(join(HOME, DOC), '# Design\n');
      const result = await runOn(repo.deps, ['item', 'doc', 'B-1', DOC, '--json']);
      expect(result.code, result.err).toBe(0);
      expect(docsIn(result.out)).toEqual([DOC]);
    });

    it('track add and queue set refuse a hosted tracker kind', async () => {
      const repo = await nodeOf(origin, START, hostedConfig());
      const track = await runOn(repo.deps, ['track', 'add', 'core', '--name', 'Core']);
      expect(track.code, track.err).toBe(4);
      const queue = await runOn(repo.deps, ['queue', 'set', 'Docs', '--item', 'B-1']);
      expect(queue.code, queue.err).toBe(4);
      expect(repo.commits).toHaveLength(0);
    });

    it('item note and item close with a reason refuse a hosted tracker kind', async () => {
      const repo = await nodeOf(origin, START, hostedConfig());
      const note = await runOn(repo.deps, ['item', 'note', 'B-1', 'Work started']);
      const commitsAfterNote = repo.commits.length;
      const close = await runOn(repo.deps, ['item', 'close', 'B-1', '--reason', 'Work is complete']);

      expect([note.code, close.code], `${note.err}${close.err}`).toEqual([4, 4]);
      expect(commitsAfterNote).toBe(0);
      expect(repo.commits).toHaveLength(0);

      for (const result of [note, close]) {
        expect(result.err).toContain('The jira board is not in this version.');
        expect(result.err).toContain('Set the tracker kind to local in the config, then run "factory item" again.');
      }
    });

    it('the claim of the active machine warns about another machine and claims the mark', async () => {
      const repo = await nodeOf(origin);
      repo.deps.seed(LAYOUT.activeMachineFile, `${JSON.stringify({ schema: schemaIds.activeMachine, machine: OTHER_MACHINE, at: '2029-12-31T10:00:00.000Z' })}\n`);
      const claimed = await claimActiveMachine(repo.deps, HOME);
      expect(claimed).toMatchObject({ ok: true, value: { claimed: true } });
      expect(repo.deps.warned.some((line) => line.includes(OTHER_MACHINE))).toBe(true);
      expect(repo.deps.files.get(LAYOUT.activeMachineFile)?.includes(OTHER_MACHINE)).toBe(false);
      expect(repo.deps.files.get(LAYOUT.activeMachineFile)).toContain(`"${activeMachine.keys.machine}"`);
    });
  });
});
