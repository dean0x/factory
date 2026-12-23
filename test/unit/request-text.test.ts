import { describe, expect, it, vi } from 'vitest';
import type { DecisionAskInput } from '../../src/board/contract.js';
import { freeRequestOf } from '../../src/board/free-request.js';
import { exitCodeFor } from '../../src/cli/errors.js';
import { localBoardOf } from '../../src/commands/board-open.js';
import { ok } from '../../src/core/result.js';
import { guardSourceOf } from '../../src/guards/effective.js';
import { dirs } from '../../src/names.js';
import { boardNode } from '../helpers/board-node.js';
import { LAYOUT } from '../helpers/board-repo.js';
import { FAKE_GITHUB_TOKEN as token } from '../helpers/fake-secret.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';

const option = { key: 'yes', text: 'Run the check', rec: true, why: 'The input is ready' };
const field = { label: 'Input', text: 'Sample rows' };
const request: DecisionAskInput = { title: 'Check the export', question: 'Can the agent run it?', options: [option], fields: [field] };
const head = 'e'.repeat(40);
const setup = async (off = false) => {
  const repo = await boardNode();
  repo.deps.seedDir(`${LAYOUT.stateDir}/${dirs.profile}`);
  repo.deps.seed(`${HOME}/docs/${token}.md`, 'Sample rows.\n');
  const deps = off ? { ...repo.deps, guards: guardSourceOf({ home: HOME, values: { secrets: 'off' }, state: null }) } : repo.deps;
  return { repo, board: localBoardOf(deps, HOME, sampleConfigWithBoard(), 'request') };
};

const stop = (name: string, command: string) => ({
  ok: false,
  error: { kind: 'safety', message: `the ${name} contains a token`, hint: `Remove the token from the ${name}. Then run "factory ${command}" again.` },
});

describe('short request text', () => {
  it.each([
    ['title', { title: token }],
    ['question', { question: token }],
    ['option key', { options: [{ ...option, key: token }] }],
    ['option text', { options: [{ ...option, text: token }] }],
    ['option reason', { options: [{ ...option, why: token }] }],
    ['field label', { fields: [{ ...field, label: token }] }],
    ['field text', { fields: [{ ...field, text: head }] }],
    ['document path', { docs: [`docs/${token}.md`] }],
  ] satisfies [string, Partial<DecisionAskInput>][])('refuses a token in the %s before a state commit', async (name, change) => {
    const { repo, board } = await setup();
    const result = await board.askDecision({ ...request, ...change });
    expect(result).toEqual(stop(name, 'request add'));
    expect(result.ok ? 0 : exitCodeFor(result.error)).toBe(4);
    expect(repo.commits).toHaveLength(0);
  });

  it('allows short text with a token when the guard is off', async () => {
    const { board } = await setup(true);
    expect(await board.askDecision({ ...request, title: token })).toEqual(ok('D-1'));
  });

  it.each([
    ['a linked approval', { ...request, link: { point: 'merge', item: 'B-1', ref: '1', head } }],
    ['a worker free form', freeRequestOf({ id: 'sample', project: 'demo', closed: ['B-1'], head, checkedAt: '2030-01-02T03:04:05.678Z' })],
  ] as const)('accepts a full head in %s made by factory', async (_name, input) => {
    const { board } = await setup();
    expect(await board.askDecision(input)).toEqual(ok('D-1'));
  });

  it.each(['close', 'document', 'log', 'record'] as const)('refuses a token in a %s before a state or proof write', async (kind) => {
    const { repo, board } = await setup();
    expect(await board.askDecision(request)).toEqual(ok('D-1'));
    const before = repo.commits.length;
    const proof = vi.fn(async () => ok({ outcome: 'stored' as const, warning: null }));
    const read = await board.decisionRequest('D-1');
    if (!read.ok) return expect(read).toMatchObject({ ok: true });
    const cases = {
      close: () => board.closeRequest('D-1', { decider: 'coordinator', decision: token }),
      document: () => board.linkRequestDoc({ id: 'D-1', path: `docs/${token}.md` }),
      log: () => board.logDecision({ title: token, decider: 'coordinator', decision: 'Run the check' }),
      record: () => board.recordDecision({ request: read.value.request, option: 'yes', note: token, at: '2030-01-02T03:04:05.678Z' }, proof),
    };
    const names = { close: 'decision text', document: 'document path', log: 'title', record: 'answer note' };
    const commands = { close: 'request close', document: 'request doc', log: 'request log', record: 'decide' };
    expect(await cases[kind]()).toEqual(stop(names[kind], commands[kind]));
    expect(repo.commits).toHaveLength(before);
    expect(proof).not.toHaveBeenCalled();
  });
});
