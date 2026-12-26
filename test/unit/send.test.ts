import { setImmediate as yieldTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { createFakeDeps, exited, registerRoot, type FakeDeps } from '../helpers/fake-deps.js';
import { seedConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { captureSink } from '../helpers/sink.js';
import { tokensOf } from '../helpers/token-budget.js';

const cwd = '/placeholder/project';
const home = '/placeholder/user';
const id = '00000000-0000-4000-8000-000000000001';
const nextId = '00000000-0000-4000-8000-000000000002';
const text = 'Count the boxes.';
const now = new Date('2026-12-25T10:00:00.000Z');
const valid = { kind: 'interactive', pid: 4101, cwd, name: 'a1', status: 'idle', sessionId: id };
interface Row extends Partial<typeof valid> {
  readonly pane?: string | null;
  readonly stat?: string | null;
}
const record = (content = text) => ({ type: 'user', message: { role: 'user', content } });
const enqueue = (content?: string) => ({ type: 'queue-operation', operation: 'enqueue', content });
const pathOf = (sessionId: string) => `${home}/.claude/projects/-placeholder-project/${sessionId}.jsonl`;

interface Options {
  readonly rows?: (list: number, chains: number) => readonly Row[] | null;
  readonly ownPane?: string;
  readonly tmuxFault?: 'mode' | 'choices' | 'shared' | 'read' | 'chain';
  readonly proof?: (read: number) => readonly object[];
  readonly slow?: boolean;
  readonly failedProof?: number;
  readonly hungProof?: boolean;
  readonly hungList?: number;
  readonly stat?: Deps['fs']['stat'];
  readonly clockJump?: { readonly onList: number; readonly ms: number };
}

const fixture = (options: Options = {}) => {
  let list = 0;
  let reads = 0;
  let rows: readonly Row[] = [];
  let typedAt = now;
  const deps: FakeDeps = createFakeDeps({ cwd, now, env: { HOME: home, TMUX_PANE: options.ownPane }, run: (call) => {
    const { command, args, timeoutMs = 0 } = call;
    // Pane and process reads run in parallel. Charge their common time once.
    if (options.slow && !(command === 'tmux' && args[0] === 'list-panes')) deps.advance(timeoutMs);
    if (command === 'claude') {
      list += 1;
      if (options.clockJump?.onList === list) deps.advance(options.clockJump.ms);
      const current = options.rows === undefined ? [{}] : options.rows(list, chains().length);
      if (current === null) return exited(1);
      rows = current;
      return exited(0, JSON.stringify(rows.map((row) => ({ ...valid, ...row }))));
    }
    if (command === 'ps') return exited(0, rows.flatMap(({ pid = valid.pid, stat = 'S+' }) => stat === null ? [] : [`${pid} 1 ${stat}`]).join('\n'));
    switch (args[0]) {
      case 'list-panes': return exited(0, rows.flatMap(({ pid = valid.pid, pane = '%1' }) => pane === null ? [] : [`${pane}|${pid}|0|`]).join('\n'));
      case 'display-message': return exited(0, args.includes('#{pane_in_mode}')
        ? (options.tmuxFault === 'mode' ? '1' : '0') : (options.tmuxFault === 'shared' ? '1' : '0'));
      case 'capture-pane': return options.tmuxFault === 'read' ? exited(1, '', text) : exited(0,
        options.tmuxFault === 'choices' ? '❯ 1. Yes\n  2. No' : recordedScreen('numbered'));
      case 'load-buffer':
      case 'send-keys':
        if (!args.includes('Enter')) return exited(0);
        typedAt = deps.now();
        return exited(options.tmuxFault === 'chain' ? 1 : 0);
      default: return exited(0);
    }
  } });
  const chains = () => deps.calls.filter(({ args }) => args.includes('send-keys') && args.includes('Enter'));
  const readTail: Deps['fs']['readTail'] = async (path, max) => {
    reads += 1;
    if (options.hungProof) return new Promise(() => {});
    if (reads === options.failedProof) return failure('read failed');
    if (options.slow) deps.advance(1_000);
    if (deps.files.has(path) || deps.dirs.has(path)) return deps.fs.readTail(path, max);
    const records = options.proof === undefined ? [record()] : options.proof(reads);
    return ok({ cut: false, text: records.map((entry) => JSON.stringify({
      ...entry, sessionId: path === pathOf(nextId) ? nextId : id, timestamp: typedAt.toISOString(),
    })).join('\n') });
  };
  const run: Deps['run'] = (command, args, callOptions) => {
    const result = deps.run(command, args, callOptions);
    return command === 'claude' && list === options.hungList ? new Promise(() => {}) : result;
  };
  const send = async (args: readonly string[] = ['a1', text], code = 0, out = 'SENT a1\n', count = 1) => {
    const sink = captureSink();
    const exit = await runCli(['send', ...args], { ...deps, run, fs: { ...deps.fs, readTail, stat: options.stat ?? deps.fs.stat } }, sink);
    const receipt = sink.out.join('');
    expect(chains()).toHaveLength(count);
    expect({ code: exit, out: receipt, err: sink.errors.join('') }).toEqual({ code, out, err: '' });
    return receipt;
  };
  return { deps, send, chains, reads: () => reads };
};

it('sends trimmed text once with a record', async () => {
  const { send, deps } = fixture();
  await send(['a1', `  ${text}  `]);
  expect(deps.calls.filter(({ input }) => input !== undefined).map(({ input }) => input)).toEqual([text]);
});

it('sends a text that starts with a dash after --', async () => {
  await fixture({ proof: () => [record('- item')] }).send(['a1', '--', '- item']);
});

it('accepts 4,000 characters without an output echo', async () => {
  const input = 'x'.repeat(4000);
  const { send, deps } = fixture({ proof: () => [record(input)] });
  const receipt = await send(['a1', input]);
  expect(tokensOf(receipt)).toBe(2);
  expect(deps.calls.find(({ args }) => args[0] === 'load-buffer')?.input === input).toBe(true);
});

it('sends at once to a busy session and reports proof of a queue entry', async () => {
  const { send, deps, reads } = fixture({ rows: () => [{ status: 'busy' }], proof: () => [enqueue(text)] });
  await send(['a1', text], 0, 'QUEUED a1\n');
  expect(deps.calls.filter(({ command }) => command === 'claude')).toHaveLength(2);
  expect(reads()).toBe(1);
});

it('has no proof from empty, different or background queue entries', async () => {
  const { send, reads, deps } = fixture({ proof: () => [enqueue(), enqueue('Different text'), enqueue('<task-notification>Count the boxes.</task-notification>')] });
  await send(['a1', text], 1, 'UNCONFIRMED a1: no arrival record. Do not send again. Run "factory look a1"\n');
  expect(reads()).toBe(10);
  expect(deps.now().getTime() - now.getTime()).toBe(9_000);
});

it('reports a draft that is in the queue with the text', async () => {
  await fixture({ proof: () => [enqueue(`Old draft\n${text}`)] })
    .send(['a1', text], 1, 'UNCONFIRMED a1: an old draft went with the text. Do not send again. Run "factory look a1"\n');
});

it('reports a draft as soon as a record shows it', async () => {
  const { send, reads } = fixture({ proof: () => [record(`Old draft\n${text}`)] });
  await send(['a1', text], 1, 'UNCONFIRMED a1: an old draft went with the text. Do not send again. Run "factory look a1"\n');
  expect(reads()).toBe(1);
});

const arrivalUnreadable = 'UNCONFIRMED a1: cannot read the arrival record. Do not send again. Run "factory look a1"\n';

it('does not claim receipt if the transcript reads fail', async () => {
  const { send, deps, reads } = fixture();
  deps.seedDir(pathOf(id));
  await send(['a1', text], 1, arrivalUnreadable);
  expect(reads()).toBe(10);
});

it('proves arrival after a failed transcript read without a second send', async () => {
  const { send, reads } = fixture({ failedProof: 1 });
  await send();
  expect(reads()).toBe(2);
});

it('reports no arrival record when the last read succeeds but finds no match', async () => {
  await fixture({ failedProof: 1, proof: () => [] })
    .send(['a1', text], 1, 'UNCONFIRMED a1: no arrival record. Do not send again. Run "factory look a1"\n');
});

it('ends with an unreadable record when the arrival reads never resolve', { timeout: 1500 }, async () => {
  const { send, deps, reads } = fixture({ hungProof: true });
  const done = send(['a1', text], 1, arrivalUnreadable);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    for (let turn = 0; turn < 3 && reads() < attempt; turn += 1) await yieldTurn();
    if (reads() < attempt) break;
    deps.advance(1_000);
  }
  await done;
  expect(reads()).toBe(10);
  expect(deps.now().getTime() - now.getTime()).toBe(19_000);
});

it.each([
  [[], 'NOT SENT -: give a session ID\n'],
  [['a1'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', text, 'extra'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', text, '--file', 'note'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', '--file', 'one', '--file', 'two'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', '   '], 'NOT SENT a1: the text to type is empty\n'],
  [['a1', '  !not a prompt'], 'NOT SENT a1: the text to type starts with an exclamation mark\n'],
  [['a1', 'one\ntwo'], 'NOT SENT a1: the text to type has a control character\n'],
  [['a1', 'one\u001btwo'], 'NOT SENT a1: the text to type has a control character\n'],
  [['a1', 'x'.repeat(4001)], 'NOT SENT a1: the text to type has more than 4000 characters\n'],
  [['a1', '--file', 'my\u0000note'], 'NOT SENT a1: the text to type has a control character\n'],
  [['a1', '--file'], 'NOT SENT a1: invalid flags. Put -- before a text that starts with a dash. Run "factory send --help"\n'],
  [['a1', '--do-not-echo'], 'NOT SENT a1: invalid flags. Put -- before a text that starts with a dash. Run "factory send --help"\n'],
] as const)('rejects bad input, case %#, before any calls', async (args, out) => {
  const { send, deps } = fixture();
  await send(args, 2, out, 0);
  expect(deps.calls).toEqual([]);
});

it.each([
  ['missing', 'MISSING'], ['a folder', 'DIR'],
])('rejects a file argument for %s before a session read', async (_label, path) => {
  const { send, deps } = fixture();
  deps.seedDir(`${cwd}/DIR`);
  await send(['a1', '--file', path], 2, 'NOT SENT a1: --file needs a regular file\n', 0);
  expect(deps.calls).toEqual([]);
});

it('ends without a send when the file check never resolves', { timeout: 1500 }, async () => {
  const { send, deps } = fixture({ stat: () => new Promise(() => {}) });
  const done = send(['a1', '--file', 'note'], 2, 'NOT SENT a1: --file needs a regular file\n', 0);
  await yieldTurn();
  deps.advance(80_000);
  await done;
  expect(deps.calls).toEqual([]);
});

it('sends an absolute file pointer, not the contents of the file', async () => {
  const pointer = 'Read /placeholder/project/read me.md and do what it says.';
  const { send, deps } = fixture({ proof: () => [record(pointer)] });
  deps.seed(`${cwd}/read me.md`, 'File contents');
  await send(['a1', '--file', './read me.md']);
  expect(deps.calls.find(({ args }) => args[0] === 'load-buffer')?.input).toBe(pointer);
});

it.each([
  ['absent', [], 2, 'NOT SENT a1: no session matches\n'],
  ['no pane', [{ pane: null }], 2, 'NOT SENT a1: the session has no pane\n'],
  ['a tie', [{}, { pid: 4102, pane: '%2' }], 2, 'NOT SENT a1: more than one session matches: %1, %2\n'],
  ['waiting', [{ status: 'waiting' }], 3, 'NOT SENT a1: the session has a dialog\n'],
  ['unknown', [{ status: 'other' }], 3, 'NOT SENT a1: the session state is unknown\n'],
  ['no process state', [{ stat: null }], 3, 'NOT SENT a1: the session is not in front\n'],
  ['failed list', null, 3, 'NOT SENT a1: cannot read the session list\n'],
] as const)('types nothing for %s at the first check', async (_case, rows, code, out) => {
  await fixture({ rows: () => rows }).send(['a1', text], code, out, 0);
});

it('shares the pane, exact name and short worker lookup with look', async () => {
  const make = () => fixture({ rows: () => [{ name: 'demo_a1' }, { name: '%1', pid: 4102, pane: '%2' }] });
  const byPane = make();
  await byPane.send(['%1', text], 0, 'SENT %1\n');
  expect(byPane.chains()[0]?.args).toContain('%1');
  await make().send(['demo_a1', text], 0, 'SENT demo_a1\n');
  const short = make();
  seedConfig(short.deps, cwd);
  registerRoot(short.deps, cwd, 'demo');
  await short.send(['a1', text]);
});

describe('an ID that is a session name and a worker ID', () => {
  const named = { name: 'a1' };
  const worker = { name: 'demo_a1', pid: 4102, sessionId: nextId, pane: '%2' };
  const inFactory = (rows: readonly Row[]) => {
    const world = fixture({ rows: () => rows });
    seedConfig(world.deps, cwd);
    registerRoot(world.deps, cwd, 'demo');
    return world;
  };
  const refused = 'NOT SENT a1: the ID is the name of the session in %1 and of the worker in %2. Use the pane ID\n';

  it.each([[['a1', text]], [['a1', text, '--clear']]])('types nothing and names both panes for %j', async (args) => {
    await inFactory([named, worker]).send(args, 2, refused, 0);
  });

  it('sends to each of the two by its pane ID', async () => {
    const world = inFactory([named, worker]);
    await world.send(['%1', text], 0, 'SENT %1\n');
    expect(world.chains()[0]?.args).toContain('%1');
  });

  it('sends to the named session when both are in the same pane and it is in front', async () => {
    await inFactory([named, { ...worker, pane: '%1', stat: 'T' }]).send(['a1', text]);
  });

  it('types nothing when both are in the same pane and the worker is in front', async () => {
    await inFactory([{ ...named, stat: 'T' }, { ...worker, pane: '%1' }]).send(['a1', text], 3, 'NOT SENT a1: the session is not in front\n', 0);
  });

  it('sends when the other session is a worker of another factory', async () => {
    await inFactory([named, { ...worker, name: 'other_a1' }]).send(['a1', text]);
  });

  it('types nothing when the factory folder cannot tell if there is a worker', async () => {
    const world = fixture({ rows: () => [named, worker] });
    world.deps.seed(`${cwd}/factory.yaml`, 'not valid: [');
    await world.send(['a1', text], 3, 'NOT SENT a1: cannot resolve the session\n', 0);
  });
});

it.each([
  ['it ends', [], 'NOT SENT a1: the target changed\n'],
  ['its process changes', [{ pid: 4102 }], 'NOT SENT a1: the target changed\n'],
  ['its session changes', [{ sessionId: nextId }], 'NOT SENT a1: the target changed\n'],
  ['its pane changes', [{ pane: '%2' }], 'NOT SENT a1: the target changed\n'],
  ['it stops', [{ stat: 'T+' }], 'NOT SENT a1: the session is not in front\n'],
  ['it moves to the background', [{ stat: 'S' }], 'NOT SENT a1: the session is not in front\n'],
  ['it opens a dialog', [{ status: 'waiting' }], 'NOT SENT a1: the session has a dialog\n'],
  ['it becomes unknown', [{ status: 'other' }], 'NOT SENT a1: the session state is unknown\n'],
  ['the list fails', null, 'NOT SENT a1: cannot read the session list\n'],
] as const)('types nothing if %s at the second check', async (_case, rows, out) => {
  await fixture({ rows: (list) => list === 1 ? [{}] : rows }).send(['a1', text], 3, out, 0);
});

it.each([
  ['mode', 'NOT SENT a1: the pane %1 is in a mode of tmux, so the keys would not reach the session. Press q in pane %1 to leave the mode. Then try again.\n'],
  ['choices', 'NOT SENT a1: the pane %1 shows a dialog or a text that looks like one. Look at pane %1 and answer the dialog there. Then try again.\n'],
  ['shared', 'NOT SENT a1: cannot confirm single-pane input for pane %1\n'],
  ['read', 'NOT SENT a1: tmux capture-pane failed (exit code 1)\n'],
] as const)('types nothing when the pane has a %s fault', async (tmuxFault, out) => {
  await fixture({ tmuxFault }).send(['a1', text], 3, out, 0);
});

it('does not retry a failed chain and uses the pane in the hint for a non-plain ID', async () => {
  const { send } = fixture({ tmuxFault: 'chain', rows: () => [{ name: 'a 1\u200b' }] });
  await send(['a 1\u200b', text], 1, 'UNCONFIRMED a 1: tmux load-buffer failed (exit code 1); the input line of pane %1 was cleared, with any draft in it. Do not send again. Run "factory look %1"\n');
});

it('prints one JSON result and no text of the message', async () => {
  const { send } = fixture({ proof: () => [enqueue(text)] });
  await send(['a1', text, '--json'], 0, '{\n  "schema": "factory.send/v1",\n  "status": "queued",\n  "reason": null,\n  "pane": "%1"\n}\n');
});

const clear = ['a1', text, '--clear'];
const uncleared = 'CLEAR UNCONFIRMED a1, text NOT SENT: no new session after /clear. Run "factory look a1" before you send again.\n';
const cleared = 'CLEARED a1, text NOT SENT. Send again without --clear\n';

it('waits for idle, clears once and sends once to the new session', async () => {
  const { send, chains, deps } = fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }] : [{ status: list === 1 ? 'busy' : 'idle' }] });
  deps.seed(pathOf(id), JSON.stringify({ ...record(), timestamp: now.toISOString(), sessionId: id }));
  await send(clear, 0, 'SENT a1\n', 2);
  expect(chains()[0]?.args).toContain('/clear');
  expect(chains()[1]?.args).toContain('paste-buffer');
  expect(deps.now().getTime() - now.getTime()).toBe(1000);
});

it('finds idle after a failed list read without a second clear or send', async () => {
  await fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }]
    : list === 2 ? null : [{ status: list === 1 ? 'busy' : 'idle' }] }).send(clear, 0, 'SENT a1\n', 2);
});

it('does not clear when the session list still fails at the end of the idle wait', async () => {
  const { send, deps } = fixture({ rows: (list) => list < 27 ? [{ status: 'busy' }] : null });
  await send(clear, 3, 'NOT SENT a1: cannot read the session list\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBe(26_000);
});

it('ends the idle wait at once after a failed list and a change of target', async () => {
  const { send, deps } = fixture({ rows: (list) => list === 2 ? null : [{ status: 'busy', pid: list === 1 ? 4101 : 4102 }] });
  await send(clear, 3, 'NOT SENT a1: the target changed\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBe(2_000);
});

it('never clears a session that stays busy', async () => {
  const { send, deps } = fixture({ rows: () => [{ status: 'busy' }] });
  await send(clear, 3, 'NOT SENT a1: the session is still busy\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBeLessThanOrEqual(30_000);
});

it('clears a session that becomes idle near the end of the wait', async () => {
  const { send, deps } = fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }] : [{ status: list < 26 ? 'busy' : 'idle' }] });
  await send(clear, 0, 'SENT a1\n', 2);
  expect(deps.now().getTime() - now.getTime()).toBe(25_000);
});

it.each([['failed', null], ['empty', []]] as const)('reads the list again after a %s list that follows the clear', async (_case, rows) => {
  await fixture({ rows: (list, count) => count === 0 ? [{}] : list === 3 ? rows : [{ sessionId: nextId }] }).send(clear, 0, 'SENT a1\n', 2);
});

it('without a new session ID, does not type the text and stops after 10 seconds', async () => {
  const { send, deps } = fixture();
  await send(clear, 1, uncleared);
  expect(deps.now().getTime() - now.getTime()).toBe(10_000);
});

it('finds the new session nine seconds after the clear', async () => {
  const { send, deps } = fixture({ rows: (list) => [{ sessionId: list < 12 ? id : nextId }] });
  await send(clear, 0, 'SENT a1\n', 2);
  expect(deps.now().getTime() - now.getTime()).toBe(9_000);
});

it('ends the wait at ten seconds if its last session list read does not end', { timeout: 1500 }, async () => {
  const { send, deps } = fixture({ hungList: 12 });
  const done = send(clear, 1, uncleared);
  for (let turn = 0; turn < 12; turn += 1) await yieldTurn();
  const elapsed = deps.now().getTime() - now.getTime();
  deps.advance(1_000);
  await done;
  expect(elapsed).toBe(9_000);
});

it('a new session of another process does not prove the clear', async () => {
  await fixture({ rows: (_list, count) => count === 0 ? [{}] : [{ pid: 4102, sessionId: nextId }] }).send(clear, 1, uncleared);
});

it('after a failed clear chain, does not type the text', async () => {
  await fixture({ tmuxFault: 'chain' }).send(clear, 1, 'CLEAR UNCONFIRMED a1, text NOT SENT: tmux send-keys failed (exit code 1); the input line of pane %1 was cleared, with any draft in it. Run "factory look a1" before you send again.\n');
});

it('reports the unconfirmed clear in JSON', async () => {
  await fixture().send([...clear, '--json'], 1, '{\n  "schema": "factory.send/v1",\n  "status": "clear-unconfirmed",\n  "reason": "no new session after /clear",\n  "pane": "%1"\n}\n');
});

it.each([
  ['a changed process', [{ pid: 4102 }], 'NOT SENT a1: the target changed\n'],
  ['a busy session', [{ status: 'busy' }], 'NOT SENT a1: the session is still busy\n'],
] as const)('does not clear if the second check sees %s', async (_case, rows, out) => {
  await fixture({ rows: (list) => list === 1 ? [{}] : rows }).send(clear, 3, out, 0);
});

it.each([
  ['dialog', [{ sessionId: nextId, status: 'waiting' }]],
  ['lost pane', [{ sessionId: nextId, pane: null }]],
  ['failed list', null],
  ['old session', [{}]],
] as const)('reports a proven clear but no text after a %s', async (_case, rows) => {
  const { send, chains } = fixture({ rows: (list, count) => count === 0 ? [{}] : list === 3 ? [{ sessionId: nextId }] : rows });
  await send(clear, 1, cleared);
  expect(chains()[0]?.args).toContain('/clear');
});

it('reports unconfirmed text after a proven clear if the keys went but no record follows', async () => {
  const { send } = fixture({ rows: (_list, count) => count === 0 ? [{}] : [{ sessionId: nextId }], proof: () => [] });
  await send(clear, 1, 'UNCONFIRMED a1: no arrival record. Do not send again. Run "factory look a1"\n', 2);
});

it('refuses clear on the caller pane and permits plain send', async () => {
  await fixture({ ownPane: '%1' }).send(clear, 2, 'NOT SENT a1: cannot clear the caller pane\n', 0);
  await fixture({ ownPane: '%1' }).send();
});

it('has enough time for slow calls through clear, a new session and all ten proof reads', async () => {
  const { send, deps, reads } = fixture({ slow: true, rows: (list, count) => count === 0 ? [{}] : [{ sessionId: list < 4 ? id : nextId }],
    proof: (read) => read === 10 ? [record()] : [] });
  await send(clear, 0, 'SENT a1\n', 2);
  expect(reads()).toBe(10);
  expect(deps.now().getTime() - now.getTime()).toBeLessThanOrEqual(80_000);
});

it('does not start a clear when too little time remains for all its steps', async () => {
  const { send, deps } = fixture({ slow: true, rows: (list) => [{ status: list < 7 ? 'busy' : 'idle' }] });
  await send(clear, 3, 'NOT SENT a1: too little time left to clear and send\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBeLessThanOrEqual(80_000);
});

it('does not type if the clock goes back during the second check', async () => {
  await fixture({ clockJump: { onList: 2, ms: -60_000 } }).send(['a1', text], 3, 'NOT SENT a1: too little time left to send\n', 0);
});

it('does not type if the second check leaves too little time to prove receipt', async () => {
  await fixture({ clockJump: { onList: 2, ms: 59_000 } }).send(['a1', text], 3, 'NOT SENT a1: too little time left to send\n', 0);
});

it('reports a proven clear when too little time is left for text', async () => {
  await fixture({ rows: (_list, count) => count === 0 ? [{}] : [{ sessionId: nextId }],
    clockJump: { onList: 4, ms: 59_000 } }).send(clear, 1, cleared);
});

it('keeps the receipt line in quiet mode', async () => {
  await fixture().send(['a1', text, '--quiet']);
});

it('reports a flag error as JSON without echo of the input', async () => {
  await fixture().send(['a1', '--secret-text', '--json'], 2, '{\n  "schema": "factory.send/v1",\n  "status": "not-sent",\n  "reason": "invalid flags. Put -- before a text that starts with a dash. Run \\"factory send --help\\"",\n  "pane": null\n}\n', 0);
});

it('explains the ID and the effects of this command', async () => {
  const sink = captureSink();
  expect(await runCli(['send', '--help'], fixture().deps, sink)).toBe(0);
  const help = sink.out.join('');
  expect(help).toContain('Usage: factory send ID ["text"] [--file F] [--clear]');
  expect(help).toContain('ID is a pane ID, an exact session name, or a short worker name.');
  expect(help).toContain('C-u deletes a half-typed text in the pane.');
  expect(help).toContain('--clear does not check pushed work or resume notes.');
  expect(help).toContain('$() and backticks in the text run in the shell of the caller.');
  expect(help).toContain('The session treats the text as text from its user.');
});
