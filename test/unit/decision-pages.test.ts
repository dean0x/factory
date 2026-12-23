import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listDecisionEvents, openDecisionPages, readDecisionEvent } from '../../src/board/decision-pages.js';
import { failure } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { raised } from '../../src/decisions/capture.js';
import { readDecisionPage, renderDecisionPage } from '../../src/decisions/page.js';
import { commitBoardChange, type BoardChange } from '../../src/state/board-commit.js';
import { boardNode } from '../helpers/board-node.js';
import { LAYOUT, LOG_PATH, WAITING_PATH } from '../helpers/board-repo.js';
import { exited, withFailingRemoves, withFailingWrites } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';

const at = '2030-01-02T03:04:05.678Z';
const answeredAt = '2030-01-02T04:00:00.000Z';
const folder = join(LAYOUT.runtimeDir, 'decision-events');
const index = 'knowledge/decisions/index.md';
const seed = () => raised({ node: 'sample', title: 'Check the export', question: 'Run the check?', decision: 'D-1',
  raised_at: at, options: [{ key: 'yes', text: 'Run the check' }], generated: { by: 'coordinator', at } });
const capture = seed();
if (!capture.ok) throw new Error(capture.error);
const path = capture.value.path;
const page = join(LAYOUT.stateDir, path);
const newWaiting = (docs?: string[]) => JSON.stringify({ intro: '', groups: [], items: [{
  id: 'D-1', title: 'Check the export', question: 'Run the check?', opened_at: at,
  options: [{ key: 'yes', text: 'Run the check' }], ...(docs === undefined ? {} : { docs }),
}] });
const empty = JSON.stringify({ intro: '', groups: [], items: [] });
const log = JSON.stringify({ rows: [{ item: 'D-1: Check the export', decision: 'Closed', date: '2030-01-02' }] });
const commit = (deps: Deps, preparePage: NonNullable<BoardChange['preparePage']>, update: 'raise' | 'document' | 'end' = 'raise',
  beforeWrite?: BoardChange['beforeWrite']) => commitBoardChange(deps, LAYOUT, {
  touched: ['waiting.json', 'decision-log.json'], command: 'request add', message: 'chore: change the request', preparePage,
  change: async () => ok(new Map(update === 'end' ? [['waiting.json', empty], ['decision-log.json', log]] :
    [['waiting.json', newWaiting(update === 'document' ? ['docs/check.md'] : undefined)]])),
  ...(beforeWrite === undefined ? {} : { beforeWrite }),
});

const setup = async (status?: number) => {
  const repo = await boardNode();
  const deps = { ...repo.deps, run: async (...args: Parameters<Deps['run']>) => {
    const words = args[1];
    if (words.includes('remote')) return words.includes('get-url') ? exited(0, 'https://example.test/team/state.git\n') :
      exited(0, status === undefined ? '' : 'origin\n');
    if (words.includes('check-ignore')) return exited(1);
    return repo.deps.run(...args);
  }, fetch: async () => ok({ status: status ?? 403 }) };
  return { ...repo, deps };
};

const namesOf = async (deps: Deps) => {
  const listed = await listDecisionEvents(deps, LAYOUT);
  if (!listed.ok) throw new Error(listed.error.message);
  return listed.value;
};
const saved = (pageCommitted: boolean) => ok({ committed: true, pageCommitted });

describe('decision pages and kept events', () => {
  it('keeps the event before proof and discards it only when the last commit shows no raise', async () => {
    const { deps, commits } = await setup();
    const writer = await openDecisionPages(deps, LAYOUT);
    let beforeProof = 0;
    const refused = failure('The proof store is full.');
    expect(await commit(deps, writer.raise(seed), 'raise', async () => {
      beforeProof = (await namesOf(deps)).length;
      return refused;
    })).toEqual(refused);
    expect(beforeProof).toBe(1);
    expect(commits).toEqual([]);
    // A stopped save can leave new text on disk. It does not mean the raise landed.
    deps.seed(WAITING_PATH, newWaiting());
    const repair = await openDecisionPages(deps, LAYOUT, { mode: 'fresh' });
    expect(await repair.repair('D-1')).toEqual(ok({ committed: false }));
    expect(await namesOf(deps)).toEqual([]);
    expect(deps.files.has(page)).toBe(false);
  });

  it('does not commit the page again after a stop between the commit and event removal', async () => {
    const { deps, commits } = await setup();
    const stopped = withFailingRemoves(deps, (file) => file.startsWith(`${folder}/`));
    const writer = await openDecisionPages(stopped, LAYOUT);
    expect(await commit(stopped, writer.raise(seed))).toEqual(saved(true));
    expect(commits[0]?.staged).toEqual(['waiting.json', path, index]);
    expect(await namesOf(deps)).toHaveLength(1);
    const repair = await openDecisionPages(deps, LAYOUT, { mode: 'fresh' });
    expect(await repair.repair('D-1')).toEqual(ok({ committed: false }));
    expect(commits).toHaveLength(1);
    expect(await namesOf(deps)).toEqual([]);
  });

  it('makes one complete page from a raise, document and close that wait for repair', async () => {
    const { deps, commits } = await setup();
    const blockedPage = withFailingWrites(deps, (file) => file === page);
    const writer = await openDecisionPages(blockedPage, LAYOUT);
    const first = () => raised({ ...capture.value.header, node: 'sample', context: {
      summary: 'The export needs a new column.', artifacts: [], command: null, working_dir: null,
    } });
    expect(await commit(blockedPage, writer.raise(first))).toEqual(saved(false));
    expect(await commit(blockedPage, writer.document(seed, (prior) => renderDecisionPage({ ...prior, context: {
      summary: prior.context?.summary ?? null, artifacts: [{ type: 'document', text: 'The check uses sample rows.' }],
      command: null, working_dir: null,
    } })), 'document')).toEqual(saved(false));
    expect(await commit(blockedPage, writer.end(seed, () => ({ resolved_at: answeredAt, resolved_by: 'none', response: null, decider: null })), 'end'))
      .toEqual(saved(false));
    expect(await namesOf(deps)).toHaveLength(3);
    const stopped = withFailingRemoves(deps, (file) => file.includes('-raise-'));
    const firstRepair = await openDecisionPages(stopped, LAYOUT, { mode: 'fresh' });
    expect(await firstRepair.repair('D-1')).toEqual(ok({ committed: true }));
    expect(await namesOf(deps)).toHaveLength(3);
    const repair = await openDecisionPages(deps, LAYOUT, { mode: 'fresh' });
    expect(await repair.repair('D-1')).toEqual(ok({ committed: false }));
    expect(await namesOf(deps)).toEqual([]);
    expect(commits.map(({ staged }) => staged)).toEqual([
      ['waiting.json'], ['waiting.json'], ['waiting.json', 'decision-log.json'], [path, index],
    ]);
    expect(readDecisionPage(deps.files.get(page) ?? '')).toMatchObject({ ok: true, value: { resolved_at: answeredAt,
      context: { summary: 'The export needs a new column.', artifacts: [{ type: 'document', text: 'The check uses sample rows.' }] },
    } });
  });

  it('keeps a redacted event in private files and commits no page on a public remote', async () => {
    const { deps, commits } = await setup(200);
    const writer = await openDecisionPages(deps, LAYOUT);
    const withToken = () => renderDecisionPage({ ...capture.value.header, request: FAKE_GITHUB_TOKEN, context: {
      summary: `Check ${FAKE_GITHUB_TOKEN}`, artifacts: [], command: null, working_dir: null,
    } });
    expect(await commit(deps, writer.raise(withToken))).toEqual(saved(false));
    const [name] = await namesOf(deps);
    expect(name).toMatch(/^D-1-raise-/);
    const event = join(folder, name ?? 'missing');
    expect(deps.files.get(event)).not.toContain(FAKE_GITHUB_TOKEN);
    expect(await deps.fs.statInfo(folder)).toMatchObject({ ok: true, value: { mode: 0o700 } });
    expect(await deps.fs.statInfo(event)).toMatchObject({ ok: true, value: { mode: 0o600 } });
    expect(commits[0]?.staged).toEqual(['waiting.json']);
    expect(deps.warned.join('\n')).toContain('The state remote can be read without a sign-in.');
    const repair = await openDecisionPages(deps, LAYOUT, { mode: 'fresh' });
    expect(await repair.repair('D-1')).toMatchObject({ ok: false });
    expect(await namesOf(deps)).toEqual([name]);
  });

  it('warns about an event write fault and still saves the board and page', async () => {
    const { deps, commits } = await setup();
    const failing = withFailingWrites(deps, (file) => file.startsWith(`${folder}/`));
    const writer = await openDecisionPages(failing, LAYOUT);
    expect(await commit(failing, writer.raise(seed))).toEqual(saved(true));
    expect(await namesOf(deps)).toEqual([]);
    expect(commits[0]?.staged).toEqual(['waiting.json', path, index]);
    expect(deps.warned.join('\n')).toContain('The event for D-1 was not kept.');
  });

  it.each(['another request', 'an edit', 'a linked folder'] as const)('keeps the event and leaves the page alone with %s', async (fault) => {
    const { deps, commits } = await setup();
    const first = fault === 'another request' ? capture.value.text.replace('decision: D-1', 'decision: D-2') : capture.value.text;
    const old = fault === 'an edit' ? `${first}\nOwner note.\n` : first;
    deps.seed(page, old);
    const watched = fault === 'a linked folder' ? { ...deps, fs: { ...deps.fs,
      lstat: (file: string) => file === join(LAYOUT.stateDir, 'knowledge') ? Promise.resolve(ok('link' as const)) : deps.fs.lstat(file),
    } } : deps;
    const writer = await openDecisionPages(watched, LAYOUT);
    expect(await commit(watched, writer.raise(seed))).toEqual(saved(false));
    expect(commits[0]?.staged).toEqual(['waiting.json']);
    expect(await namesOf(deps)).toHaveLength(1);
    expect(deps.files.get(page) === old).toBe(true);
    expect(deps.warned.join('\n')).toContain(fault === 'another request' ? 'does not belong to D-1' :
      fault === 'an edit' ? 'does not match its saved form' : 'is a link');
  });

  it('keeps the committed context when a hand edit has valid page text', async () => {
    const { deps } = await setup();
    const writer = await openDecisionPages(deps, LAYOUT);
    const first = () => raised({ ...capture.value.header, node: 'sample', context: {
      summary: 'Committed context.', artifacts: [], command: null, working_dir: null,
    } });
    expect(await commit(deps, writer.raise(first))).toEqual(saved(true));
    const original = deps.files.get(page) ?? '';
    deps.seed(page, original.replaceAll('Committed context.', 'Edited context.'));
    const close = writer.end(seed, () => ({ resolved_at: answeredAt, resolved_by: 'none', response: null, decider: null }));
    expect(await commit(deps, close, 'end')).toEqual(saved(false));
    const [name = 'missing'] = await namesOf(deps);
    expect(deps.files.get(join(folder, name))).not.toContain('Edited context.');
    deps.seed(page, original);
    const repair = await openDecisionPages(deps, LAYOUT, { mode: 'fresh' });
    expect(await repair.repair('D-1')).toEqual(ok({ committed: true }));
    expect(readDecisionPage(deps.files.get(page) ?? '')).toMatchObject({ ok: true, value: {
      resolved_at: answeredAt, context: { summary: 'Committed context.' },
    } });
  });

  it.each(['"extra":true,', '"version":1,'])('counts and names a damaged event with %s without removing it', async (extra) => {
    const { deps } = await setup(200);
    const writer = await openDecisionPages(deps, LAYOUT);
    expect(await commit(deps, writer.raise(seed))).toEqual(saved(false));
    const [name = 'missing'] = await namesOf(deps);
    const event = join(folder, name);
    const text = deps.files.get(event) ?? '';
    deps.seed(event, text.replace(/^\{/, `{${extra}`));
    expect(await readDecisionEvent(deps, LAYOUT, name)).toMatchObject({ ok: false, error: { message: `The decision event ${name} is invalid.` } });
    const repair = await openDecisionPages({ ...deps, fetch: async () => ok({ status: 403 }) }, LAYOUT, { mode: 'fresh' });
    expect(await repair.repair('D-1')).toMatchObject({ ok: false });
    expect(await namesOf(deps)).toEqual([name]);
    expect(deps.files.has(LOG_PATH)).toBe(true);
  });
});
