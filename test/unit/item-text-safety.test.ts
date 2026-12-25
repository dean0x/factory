import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { allOn } from '../../src/guards/effective.js';
import { guardIds, guardValues, itemWords } from '../../src/names.js';
import { checkFileTokens } from '../../src/safety/secrets.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { HOME } from '../helpers/guard-fixture.js';
import { seedGuardedHome } from '../helpers/guarded-node.js';
import { sampleBoard, sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const BOARD = boardText([itemRecord('B-1')]);

const withOwner = async () => {
  const repo = await boardNode({ board: BOARD });
  const sample = sampleConfigWithBoard();
  const owner = { ...sample.core.owner, display: 'Ada', prefix: '[From {owner}, by {node}, at {date}] ' };
  seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...sample, core: { ...sample.core, owner } } });
  return repo;
};

describe('the owner prefix in item text', () => {
  it.each([
    ['note', ['note', 'B-1']],
    ['reason', ['close', 'B-1', '--reason']],
  ])('refuses the prefix with extra spaces in the %s', async (what, args) => {
    const repo = await withOwner();
    const sink = captureSink();
    const text = '[From  Ada, by worker, at 2030-01-02] Work can continue';
    const code = await runCli(['item', '--home', HOME, ...args, text], repo.deps, sink);
    expect(sink.errors.join('')).toContain(`the ${what} must not include the owner prefix`);
    expect(code).toBe(2);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('track name changes', () => {
  const board = boardText([], [{ id: 'core', name: 'Core', roadmap: false }]);
  const token = `ghp_${'a'.repeat(36)}`;

  it.each([
    ['Core\u200b', 2, 'screen does not show'],
    [token, 4, 'the track name looks like a token\nRemove the token from the text. Then run "factory track update" again.'],
    ['[From Test Owner, typed by demo at the owner\'s explicit instruction, 2030-01-01] Name', 2, 'must not include the owner prefix'],
  ] as const)('refuses unsafe track names without a write', async (name, code, reason) => {
    const repo = await boardNode({ board });
    const sink = captureSink();
    expect(await runCli(['track', 'update', 'core', '--name', name, '--home', HOME], repo.deps, sink)).toBe(code);
    const error = sink.errors.join('');
    expect(error).toContain(reason);
    expect(error).not.toContain(name);
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });
});

describe('queue row removal', () => {
  it.each([
    ['a variation selector', 'Docs\ufe0f', 'Docs'],
    ['a zero-width joiner', 'Docs\u200d', 'Docs'],
    ['a zero-width space', 'Docs\u200b', 'Docs'],
    ['a hex run', 'a1b2c3d4e5'.repeat(4), '<key>'],
    ['the owner prefix', "[From Test Owner, typed by demo at the owner's explicit instruction, 2030-01-01] Docs", '[From Test Owner'],
  ])('removes the exact row with %s', async (_case, name, shown) => {
    const keep = { name: 'Docs', items: [] };
    const repo = await boardNode({ board: boardText([], [], [keep, { name, items: [] }]) });
    const sink = captureSink();
    expect(await runCli(['queue', 'remove', name, '--home', HOME], repo.deps, sink)).toBe(0);
    expect(sink.errors.join('')).toBe('');
    expect(sink.out.join('')).toContain(`Removed the row from the queue: ${shown}`);
    expect(sink.out.join('')).not.toMatch(/[\ufe0f\u200d\u200b]/u);
    expect(sink.out.join('')).not.toContain('a1b2c3d4e5'.repeat(4));
    expect(repo.textOf('board.json')).toBe(boardText([], [], [keep]));
    expect(repo.commits.map((commit) => commit.staged)).toEqual([['board.json']]);
  });

  it('hides a token-like name in JSON and in an error', async () => {
    const name = 'a1b2c3d4e5'.repeat(4);
    const repo = await boardNode({ board: boardText([], [], [{ name, items: [] }]) });
    const sink = captureSink();
    const args = ['queue', 'remove', name, '--home', HOME, '--json'];
    expect(await runCli(args, repo.deps, sink)).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({ row: { name: '<key>' } });
    const absent = captureSink();
    expect(await runCli(args, repo.deps, absent)).toBe(2);
    expect(absent.errors.join('')).toContain('no row with that exact name');
    expect(absent.errors.join('')).not.toContain(name);
  });
});

describe('parent IDs', () => {
  const setup = sampleBoard();
  const config = sampleConfigWithBoard({ ...setup, fields: [...(setup.fields ?? []), { name: 'part-of', target: 'item', kind: 'item', required: false }] });
  const board = boardText([itemRecord('B-1'), itemRecord('B-2')]);

  it.each([
    ['update', '--parent', ['B-1']],
    ['update', '--field', ['B-1']],
    ['add', '--parent', ['--title', 'New', '--field', 'priority=P1']],
    ['add', '--field', ['--title', 'New', '--field', 'priority=P1']],
  ])('checks text from item %s %s without echoing it', async (action, flag, words) => {
    for (const [text, code, reason] of [
      ['B-2\u200b', 2, 'screen does not show'],
      [`ghp_${'a'.repeat(36)}`, 4, 'parent ID looks like a token'],
      ['B-2', 2, 'must not include the owner prefix'],
    ] as const) {
      const repo = await boardNode({ board, config });
      if (text === 'B-2') {
        const owner = { ...config.core.owner, display: 'B-2', prefix: '{owner}' };
        seedGuardedHome(repo.deps, HOME, { off: ['secrets', 'board-edits'], config: { ...config, core: { ...config.core, owner } } });
      }
      const sink = captureSink();
      expect(await runCli(['item', action, ...words, flag, flag === '--field' ? `part-of=${text}` : text, '--home', HOME], repo.deps, sink)).toBe(code);
      expect(sink.errors.join('')).toContain(reason);
      expect(sink.errors.join('')).not.toContain(text);
      expect(repo.textOf('board.json')).toBe(board);
      expect(repo.commits).toEqual([]);
    }
  });
});

describe('chosen item ID text', () => {
  it.each([
    ['B-2\u200b', 2, 'screen does not show'],
    [`ghp_${'a'.repeat(36)}`, 4, 'item ID looks like a token'],
    ['B-2', 2, 'must not include the owner prefix'],
  ] as const)('refuses an unsafe ID without a write', async (text, code, reason) => {
    const repo = await boardNode({ board: BOARD });
    if (text === 'B-2') {
      const config = sampleConfigWithBoard();
      const owner = { ...config.core.owner, display: 'B-2', prefix: '{owner}' };
      seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...config, core: { ...config.core, owner } } });
    }
    const sink = captureSink();
    expect(await runCli(['item', 'add', '--title', 'New', '--field', 'priority=P1', '--id', text, '--home', HOME], repo.deps, sink)).toBe(code);
    expect(sink.errors.join('')).toContain(reason);
    expect(sink.errors.join('')).not.toContain(text);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('text in an atomic item edit', () => {
  it.each([
    [['add', '--title', 'New', '--field', 'priority=P1'], 'state', 'open'],
    [['update', 'B-1'], 'state', 'doing'],
    [['update', 'B-1'], 'stage', 'building'],
    [['update', 'B-1'], 'clear', 'type'],
  ] as const)('refuses unsafe text in --%s', async (args, flag, valid) => {
    for (const [text, code, reason] of [
      [`${valid}\u200b`, 2, 'screen does not show'],
      [`ghp_${'a'.repeat(36)}`, 4, 'looks like a token'],
      [valid, 2, 'must not include the owner prefix'],
    ] as const) {
      const repo = await boardNode({ board: BOARD });
      if (text === valid) {
        const config = sampleConfigWithBoard();
        const owner = { ...config.core.owner, display: valid, prefix: '{owner}' };
        seedGuardedHome(repo.deps, HOME, { off: ['secrets', 'board-edits'], config: { ...config, core: { ...config.core, owner } } });
      }
      const sink = captureSink();
      expect(await runCli(['item', ...args, `--${flag}`, text, '--home', HOME], repo.deps, sink)).toBe(code);
      expect(sink.errors.join('')).toContain(reason);
      expect(sink.errors.join('')).not.toContain(text);
      expect(repo.textOf('board.json')).toBe(BOARD);
      expect(repo.commits).toEqual([]);
    }
  });
});

describe('item list parent filter text', () => {
  const setup = sampleBoard();
  const config = sampleConfigWithBoard({ ...setup, fields: [...(setup.fields ?? []), { name: 'part-of', target: 'item', kind: 'item', required: false }] });

  it.each([
    ['a hidden character', 'B-1\u200b', 2, 'screen does not show'],
    ['a token-like value', `ghp_${'a'.repeat(36)}`, 4, 'looks like a token'],
    ['the owner prefix', 'B-1', 2, 'must not include the owner prefix'],
  ] as const)('refuses a parent filter with %s', async (_case, text, code, reason) => {
    const repo = await boardNode({ board: BOARD, config });
    if (text === 'B-1') {
      const owner = { ...config.core.owner, display: 'B-1', prefix: '{owner}' };
      seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...config, core: { ...config.core, owner } } });
    }
    const sink = captureSink();
    expect(await runCli(['item', 'list', '--parent', text, '--home', HOME], repo.deps, sink)).toBe(code);
    expect(sink.errors.join('')).toContain(reason);
    expect(sink.errors.join('')).not.toContain(text);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('new issue text', () => {
  const ordinary = 'Repo#12';
  const token = 'a1b2c3d4e5'.repeat(4);

  const update = ['update', 'B-1'];
  const add = ['add', '--title', 'New', '--field', 'priority=P1'];

  it.each([['issue', update], ['remove-issue', update], ['issue', add]])('refuses a token or a hidden character in --%s with %j', async (flag, words) => {
    for (const [text, expected, message] of [
      [`${token}#12`, 4, 'the issue reference looks like a token'],
      [`${ordinary}\u200b`, 2, 'an issue reference must look like'],
    ] as const) {
      const repo = await boardNode({ board: BOARD });
      const sink = captureSink();
      expect(await runCli(['item', '--home', HOME, ...words, `--${flag}`, text], repo.deps, sink)).toBe(expected);
      expect(sink.errors.join('')).toContain(message);
      expect(sink.errors.join('')).not.toContain(text);
      expect(repo.textOf('board.json')).toBe(BOARD);
      expect(repo.commits).toEqual([]);
    }
  });

  it.each([['issue', update], ['remove-issue', update], ['issue', add]])('refuses the owner prefix in --%s with %j and secrets off', async (flag, words) => {
    const repo = await boardNode({ board: BOARD });
    const sample = sampleConfigWithBoard();
    const owner = { ...sample.core.owner, display: 'Ada', prefix: '{owner}/' };
    seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...sample, core: { ...sample.core, owner } } });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, ...words, `--${flag}`, `Ada/${ordinary}`], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('the issue reference must not include the owner prefix');
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('result text', () => {
  const token = 'a1b2c3d4e5'.repeat(4);

  it.each(['result', 'ref', 'result-version', 'at', 'text'])('checks tokens and hidden characters in --%s', async (flag) => {
    for (const [text, expected, message] of [
      [token, 4, 'the item result looks like a token'],
      ['shipped\u200b', 2, {
        result: 'the result kind must be a token', at: 'the result time must be a UTC time with Z',
      }[flag] ?? 'holds a character that the screen does not show'],
    ] as const) {
      const repo = await boardNode({ board: BOARD });
      const sink = captureSink();
      const args = flag === 'result' ? [] : ['--result', 'shipped'];
      expect(await runCli(['item', '--home', HOME, 'close', 'B-1', ...args, `--${flag}`, text], repo.deps, sink)).toBe(expected);
      expect(sink.errors.join('')).toContain(message);
      expect(sink.errors.join('')).not.toContain(text);
      expect(repo.textOf('board.json')).toBe(BOARD);
      expect(repo.commits).toEqual([]);
    }
  });

  it.each(['result', 'ref', 'result-version', 'at', 'text'])('refuses the owner prefix in --%s with secrets off', async (flag) => {
    const repo = await boardNode({ board: BOARD });
    const sample = sampleConfigWithBoard();
    const owner = { ...sample.core.owner, display: '2030', prefix: '{owner}' };
    seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...sample, core: { ...sample.core, owner } } });
    const sink = captureSink();
    const args = flag === 'result' ? [] : ['--result', 'shipped'];
    const text = flag === 'at' ? '2030-01-01T00:00:00Z' : '2030-shipped';
    expect(await runCli(['item', '--home', HOME, 'close', 'B-1', ...args, `--${flag}`, text], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('must not include the owner prefix');
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('doc links', () => {
  const hex = 'a1b2c3d4e5'.repeat(4);
  const page = 'https://example.test';
  const random = 'k7Qz2Lm9Xw4Rt8Vb3Nc6Hj1Pf5Gd0Ys7Ua2Ke9Wq4Zx1';
  const withFolder = async (off: readonly string[] = []) => {
    const repo = await boardNode({ board: BOARD, env: { PATH: '/bin', HOME: '/person', XDG_STATE_HOME: '/local/state' } });
    const sample = sampleConfigWithBoard();
    const owner = { ...sample.core.owner, display: 'guides', prefix: '{owner}:' };
    const core = { ...sample.core, doc_folders: { guides: '/exports/guides' }, ...(off.length === 0 ? {} : { owner }) };
    seedGuardedHome(repo.deps, HOME, { off: [...off], config: { ...sample, core } });
    return repo;
  };

  it.each([
    `${page}/Acme/Service2/blob/main/docs/architecture/Overview.md`,
    'https://github.com/Work/Project2024/DesignNotes2/PlanForReview.md',
    'https://github.com/acme/Shop/blob/main/docs/Architecture2025/Overview.md#Goals-For-2025',
    `${page}/pages/Design-Notes-For-The-2025-Release-Of-The-Platform`,
    `${page}/Team-Meeting-Notes-0a1b2c3d4e5f60718293a4b5c6d7e8f9`,
    `https://docs.google.com/document/d/${random}/edit?usp=sharing#heading=h.1`,
    `https://drive.google.com/file/d/${random}/view`,
    `https://acme.sharepoint.com/:w:/s/Team/${random}?e=a1B2c3`,
  ])('accepts the ordinary address %s', async (text) => {
    const repo = await boardNode({ board: BOARD });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'doc', 'B-1', text], repo.deps, sink), sink.errors.join('')).toBe(0);
    expect(JSON.parse(repo.textOf('board.json') ?? '')).toMatchObject({ items: [{ docs: [text] }] });
    expect(repo.commits).toHaveLength(1);
  });

  it.each([
    'Documents/Reports/2025/Quarter4/FinalVersion/summary.md',
    'Work/Project2024/DesignNotes2/PlanForReview.md',
    'Notes/MeetingNotes_ProductReview2025Q4Planning_Final.md',
  ])('accepts the ordinary folder path %s', async (path) => {
    const repo = await withFolder();
    repo.deps.seed(`/exports/guides/${path}`, '# Plan');
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'doc', 'B-1', `guides:${path}`], repo.deps, sink), sink.errors.join('')).toBe(0);
    expect(JSON.parse(repo.textOf('board.json') ?? '')).toMatchObject({ items: [{ docs: [`guides:${path}`] }] });
    expect(repo.commits).toHaveLength(1);
  });

  it.each([
    [`${hex}.md`, [], 4, 'the doc entry looks like a token'],
    [`${random}.md`, [], 4, 'the doc entry looks like a token'],
    ['plan\u200b.md', [], 2, 'the doc folder path must use one visible line'],
    ['plan.md', ['secrets'], 2, 'the doc entry must not include the owner prefix'],
  ] as const)('refuses the folder path %j without echoing it', async (path, off, expected, message) => {
    const repo = await withFolder(off);
    repo.deps.seed(`/exports/guides/${path}`, '# Plan');
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'doc', 'B-1', `guides:${path}`, '--json'], repo.deps, sink)).toBe(expected);
    const shown = sink.errors.join('') + sink.out.join('');
    expect(shown).toContain(message);
    expect(shown).not.toContain(`guides:${path}`);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    [`${page}/guides/pre-${hex}`, 4, 'the web address looks like a token'],
    [`${page}?ref=${hex}`, 4, 'the web address looks like a token'],
    [`${page}#${hex}`, 4, 'the web address looks like a token'],
    [`${page}/share-link/${random}`, 4, 'the web address looks like a token'],
    [`${page}/links/${random.slice(0, 21)}-${random.slice(21)}/show`, 4, 'the web address looks like a token'],
    [`${page}/guide?next=/team-pages/${random}`, 4, 'the web address looks like a token'],
    [`${page}/guide?key=${random}`, 4, 'the web address looks like a token'],
    [`${page}/guide#${random}`, 4, 'the web address looks like a token'],
    [`${page}/guide?key=${random.slice(0, 20)}/${random.slice(20)}`, 4, 'the web address looks like a token'],
    [`https://docs.google.com/document/d/pre-${hex}/edit`, 4, 'the web address looks like a token'],
    [`https://docs.google.com/document/d/one?key=${random}`, 4, 'the web address looks like a token'],
    [`https://docs.google.com.example.test/d/${random}`, 4, 'the web address looks like a token'],
    [`https://${['hooks', 'slack', 'com'].join('.')}/services/T0/B0/x1`, 4, 'the web address looks like a token'],
    [`https://${['discord', 'com'].join('.')}/api/webhooks/1/x1`, 4, 'the web address looks like a token'],
    [`http://example.test/${hex}`, 2, 'the web address must start with https://'],
    [`${page}/guides/one\u200b`, 2, 'the web address must use visible ASCII and no backslash'],
  ])('refuses an address without echoing it', async (text, expected, message) => {
    const repo = await boardNode({ board: BOARD });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'doc', 'B-1', text], repo.deps, sink)).toBe(expected);
    expect(sink.errors.join('')).toContain(message);
    expect(sink.errors.join('')).not.toContain(text);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });

  it.each([hex, 'a1b2c3d4'.repeat(8)])('accepts a whole commit path part and makes no second commit', async (head) => {
    const repo = await boardNode({ board: BOARD });
    const args = ['item', '--home', HOME, 'doc', 'B-1', `${page}/changes/${head}/show`];
    expect(await runCli(args, repo.deps, captureSink())).toBe(0);
    const stored = repo.textOf('board.json');
    expect(await runCli(args, repo.deps, captureSink())).toBe(0);
    expect(repo.textOf('board.json')).toBe(stored);
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses the owner prefix in a web link with secrets off', async () => {
    const repo = await boardNode({ board: BOARD });
    const sample = sampleConfigWithBoard();
    const owner = { ...sample.core.owner, display: 'example.test', prefix: 'https://{owner}/' };
    seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...sample, core: { ...sample.core, owner } } });
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'doc', 'B-1', `${page}/guide`], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('the doc entry must not include the owner prefix');
    expect(sink.errors.join('')).not.toContain(`${page}/guide`);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });

  it('checks the content of a file with a picture name', async () => {
    const repo = await boardNode({ board: BOARD });
    repo.deps.seed(`${HOME}/docs/slide.png`, `PNG\u0000${hex}\u0000`);
    const sink = captureSink();
    expect(await runCli(['item', '--home', HOME, 'doc', 'B-1', 'docs/slide.png'], repo.deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('Remove the token from the doc file');
    expect(sink.errors.join('')).not.toContain(hex);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('a refused value that looks like a token', () => {
  const token = `ghp_${'a'.repeat(36)}`;

  it.each([
    ['epic', token],
    ['item', token],
    ['track', token],
    ['queue', token],
    ['item', 'update', token, '--title', 'New'],
    ['item', 'update', 'B-1', '--track', token],
    ['item', 'update', 'B-1', '--field', token],
    ['item', 'update', 'B-1', '--field', `${token}=x`],
    ['item', 'move', 'B-1', '--state', token],
    ['item', 'move', 'B-1', '--stage', token],
    ['item', 'doc', 'B-1', token],
    ['item', 'doc', 'B-1', `../${token}`],
    ['item', 'list', '--track', token],
    ['epic', 'update', token, '--title', 'New'],
    ['epic', 'remove', token],
    ['track', 'remove', token],
  ])('is not repeated by %s %s %s', async (...words) => {
    for (const json of [[], ['--json']]) {
      const repo = await boardNode({ board: BOARD });
      const sink = captureSink();
      expect(await runCli([...words, '--home', HOME, ...json], repo.deps, sink)).not.toBe(0);
      const shown = sink.errors.join('') + sink.out.join('');
      expect(shown).not.toBe('');
      expect(shown).not.toContain(token.slice(0, 12));
      expect(repo.textOf('board.json')).toBe(BOARD);
      expect(repo.commits).toEqual([]);
    }
  });

  it('is still shown when it is an ordinary value', async () => {
    const repo = await boardNode({ board: BOARD });
    const sink = captureSink();
    expect(await runCli(['epic', 'rename', '--home', HOME], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('unknown subcommand "rename"');
  });
});

describe('checkFileTokens', () => {
  const shortHead = 'abcdef0';
  const fullHead = shortHead + '1'.repeat(33);
  const hint = 'Remove the token from the text.';

  it('uses the item text reason and does not repeat any input text', () => {
    expect(checkFileTokens(`Private text: ${fullHead}`, allOn, hint, itemWords.noteToken)).toEqual({
      ok: false,
      error: { kind: 'safety', message: 'the note or close reason looks like a token', hint },
    });
  });

  it('keeps the task text reason when the caller gives no reason', () => {
    expect(checkFileTokens(fullHead, allOn, hint)).toEqual({
      ok: false,
      error: { kind: 'safety', message: 'the task text looks like a token', hint },
    });
  });

  it('accepts a short commit id with the secrets guard on', () => {
    expect(checkFileTokens(shortHead, allOn, hint, itemWords.noteToken)).toEqual({ ok: true, value: undefined });
  });

  it('accepts a full commit id with the secrets guard off', () => {
    const guards = { [guardIds.secrets]: guardValues.off };
    expect(checkFileTokens(fullHead, guards, hint, itemWords.noteToken)).toEqual({ ok: true, value: undefined });
  });
});
