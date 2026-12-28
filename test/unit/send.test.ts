import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { createFakeDeps, exited, registerRoot, type FakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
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
  readonly screen?: () => string;
  /** What the read of the screen with its escape codes gives, or null for a read that fails. Default: an empty input box. */
  readonly styled?: (read: number) => string | null;
  readonly tmuxFault?: 'mode' | 'choices' | 'other-prompt' | 'no-box' | 'read' | 'chain';
  readonly proof?: (read: number, input: string | undefined) => readonly object[];
  readonly failedProof?: number;
  readonly stdin?: string;
  readonly readStdin?: Deps['readStdin'];
  readonly ownPane?: string;
  readonly stateHome?: string;
  readonly workers?: readonly string[];
  readonly git?: RunHandler;
}

const screenOf = (fault: Options['tmuxFault']): string => {
  switch (fault) {
    case 'choices': return '❯ 1. Yes\n  2. No';
    case 'other-prompt': return recordedScreen('shell-mode');
    case 'no-box': return '$ ';
    default: return recordedScreen('numbered');
  }
};

/** The prompt line of Claude Code, with its colour codes, and then what stands in the input box. */
const promptLine = (rest: string) => `\u001b[38;5;248m❯\u00a0\u001b[39m${rest}`;
const boxed = (...inside: readonly string[]) => ['─'.repeat(40), ...inside, '─'.repeat(40), '  ? for shortcuts'].join('\n');
const draftScreen = (rest: string) => boxed(promptLine(rest));
const isStyledRead = ({ args }: { readonly args: readonly string[] }) => args[0] === 'capture-pane' && args.includes('-e');

const keyCalls = (deps: FakeDeps) => deps.calls.filter(({ args }) => args.includes('send-keys') || args.includes('paste-buffer'));

const fixture = (options: Options = {}) => {
  let list = 0;
  let reads = 0;
  let styledReads = 0;
  let rows: readonly Row[] = [];
  let typedAt = now;
  let input: string | undefined;
  const filesAtEnter: ReadonlyMap<string, string>[] = [];
  const deps: FakeDeps = createFakeDeps({ cwd, now, ...(options.stdin === undefined ? {} : { stdin: options.stdin }), env: {
    HOME: home, TMUX_PANE: options.ownPane, XDG_STATE_HOME: options.stateHome,
  }, run: (call) => {
    const { command, args } = call;
    if (command === 'claude') {
      list += 1;
      const current = options.rows === undefined ? [{}] : options.rows(list, chains().length);
      if (current === null) return exited(1);
      rows = current;
      return exited(0, JSON.stringify(rows.map((row) => ({ ...valid, ...row }))));
    }
    if (command === 'git' && options.git !== undefined) return options.git(call);
    if (command === 'ps') return exited(0, rows.flatMap(({ pid = valid.pid, stat = 'S+' }) => stat === null ? [] : [`${pid} 1 ${stat}`]).join('\n'));
    switch (args[0]) {
      case 'list-panes':
        return args.includes('-s') ? exited(0, options.workers?.join('\n') ?? '')
          : exited(0, rows.flatMap(({ pid = valid.pid, pane = '%1' }) => pane === null ? [] : [`${pane}|${pid}|0|`]).join('\n'));
      case 'show-options': return exited(0, cwd);
      case 'display-message': return exited(0, options.tmuxFault === 'mode' ? '1' : '0');
      case 'capture-pane':
        if (args.includes('-e')) {
          styledReads += 1;
          const styled = options.styled === undefined ? draftScreen('') : options.styled(styledReads);
          return styled === null ? exited(1, '', 'gone') : exited(0, styled);
        }
        return options.tmuxFault === 'read' ? exited(1, '', text) : exited(0, options.screen?.() ?? screenOf(options.tmuxFault));
      case 'load-buffer':
      case 'send-keys':
        if (!args.includes('Enter')) return exited(0);
        typedAt = deps.now();
        input = call.input;
        filesAtEnter.push(new Map(deps.files));
        return exited(options.tmuxFault === 'chain' ? 1 : 0);
      default: return exited(0);
    }
  } });
  const chains = () => keyCalls(deps).filter(({ args }) => args.includes('Enter'));
  const readTail: Deps['fs']['readTail'] = async (path, max) => {
    reads += 1;
    if (reads === options.failedProof) return failure('read failed');
    if (deps.files.has(path) || deps.dirs.has(path)) return deps.fs.readTail(path, max);
    const records = options.proof === undefined ? [record()] : options.proof(reads, input);
    return ok({ cut: false, text: records.map((entry) => JSON.stringify({
      ...entry, sessionId: path === pathOf(nextId) ? nextId : id, timestamp: typedAt.toISOString(),
    })).join('\n') });
  };
  const send = async (args: readonly string[] = ['a1', text], code = 0, out = 'SENT a1\n', count = 1) => {
    const sink = captureSink();
    const exit = await runCli(['send', ...args], { ...deps, readStdin: options.readStdin ?? deps.readStdin, fs: { ...deps.fs, readTail } }, sink);
    const receipt = sink.out.join('');
    expect(chains()).toHaveLength(count);
    expect({ code: exit, out: receipt, err: sink.errors.join('') }).toEqual({ code, out, err: '' });
    return receipt;
  };
  return { deps, send, chains, filesAtEnter, reads: () => reads };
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
  expect(deps.sleeps).toEqual([]);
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

it.each([
  [[], 'NOT SENT -: give a session ID\n'],
  [['a1'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', text, 'extra'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', text, '--file', 'note'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', '--file', 'one', '--file', 'two'], 'NOT SENT a1: give one text or --file\n'],
  [['a1', '   '], 'NOT SENT a1: the text to type is empty\n'],
  [['a1', '--file', 'my\u0000note'], 'NOT SENT a1: the file path cannot be typed on one plain line\n'],
  [['a1', '--compact', '--clear', text], 'NOT SENT a1: use --compact or --clear, not both\n'],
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

it('sends an absolute file pointer, not the contents of the file', async () => {
  const pointer = 'Read /placeholder/project/read me.md and do what it says.';
  const { send, deps } = fixture({ proof: () => [record(pointer)] });
  deps.seed(`${cwd}/read me.md`, 'File contents');
  await send(['a1', '--file', './read me.md']);
  expect(deps.calls.find(({ args }) => args[0] === 'load-buffer')?.input).toBe(pointer);
  expect([...deps.files.values()]).toEqual(['File contents']);
});

it.each([
  ['absent', [], 2, 'NOT SENT a1: no session matches\n'],
  ['no pane', [{ pane: null }], 2, 'NOT SENT a1: the session has no pane\n'],
  ['a tie', [{}, { pid: 4102, pane: '%2' }], 2, 'NOT SENT a1: more than one session matches: %1, %2\n'],
  ['a session that is stopped', [{ stat: 'T+' }], 3, 'NOT SENT a1: the session is not in front\n'],
  ['a session in the background, with a shell in front', [{ stat: 'S' }], 3, 'NOT SENT a1: the session is not in front\n'],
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

it('sends to a session that waits or has no known state when the screen shows the normal prompt', async () => {
  await fixture({ rows: () => [{ status: 'waiting' }] }).send();
  await fixture({ rows: () => [{ status: 'other' }] }).send();
});

it.each([
  ['mode', 'NOT SENT a1: the pane %1 is in a mode of tmux, so the keys would not reach the session. Press q in pane %1 to leave the mode. Then try again.\n'],
  ['choices', 'NOT SENT a1: the pane %1 shows a dialog or a text that looks like one. Look at pane %1 and answer the dialog there. Then try again.\n'],
  ['other-prompt', 'NOT SENT a1: the input box of pane %1 is not at its normal prompt. Look at pane %1 and clear its input box. Then try again.\n'],
  ['no-box', 'NOT SENT a1: no input box was found. Look at pane %1 and clear its input box. Then try again.\n'],
  ['read', 'NOT SENT a1: tmux capture-pane failed (exit code 1)\n'],
] as const)('types nothing when the pane has a %s fault', async (tmuxFault, out) => {
  await fixture({ tmuxFault }).send(['a1', text], 3, out, 0);
});

it('does not retry a failed chain and uses the pane in the hint for a non-plain ID', async () => {
  const { send } = fixture({ tmuxFault: 'chain', rows: () => [{ name: 'a 1\u001b' }] });
  await send(['a 1\u001b', text], 1, 'UNCONFIRMED a 1: tmux load-buffer failed (exit code 1); the input line of pane %1 was cleared, with any draft in it. Do not send again. Run "factory look %1"\n');
});

it('prints one JSON result and no text of the message', async () => {
  const { send } = fixture({ proof: () => [enqueue(text)] });
  await send(['a1', text, '--json'], 0, '{\n  "schema": "factory.send/v1",\n  "status": "queued",\n  "reason": null,\n  "pane": "%1"\n}\n');
});

const clear = ['a1', text, '--clear'];
const uncleared = 'CLEAR UNCONFIRMED a1, text NOT SENT: no new session after /clear. Run "factory look a1" before you send again.\n';
const cleared = 'CLEARED a1, text NOT SENT. Run "factory look a1" before you send again without --clear\n';
const changed = 'NOT SENT a1: the conversation changed. To send to the open conversation, run "factory send %1 TEXT".\n';

it('clears nothing if the conversation changes in the wait', async () => {
  const { send, deps } = fixture({ rows: (list) => list === 1 ? [{ status: 'busy' }] : [{ sessionId: nextId }] });
  await send(clear, 3, changed, 0);
  expect(deps.now().getTime() - now.getTime()).toBe(1000);
});

it('clears nothing if the conversation changes at the clear prompt', async () => {
  const { send } = fixture({ rows: (list) => list === 1 ? [{}] : [{ sessionId: nextId }] });
  await send(clear, 3, changed, 0);
});

it('reports the clear but sends no text if the conversation changes after the clear', async () => {
  const otherId = '00000000-0000-4000-8000-000000000003';
  const { send, chains } = fixture({ rows: (list, count) =>
    count === 0 ? [{}] : [{ sessionId: list === 3 ? nextId : otherId }] });
  await send(clear, 1, cleared);
  expect(chains()[0]?.args).toContain('/clear');
});

it('waits for idle, clears once and sends once to the new session', async () => {
  const { send, chains, deps } = fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }] : [{ status: list === 1 ? 'busy' : 'idle' }] });
  deps.seed(pathOf(id), JSON.stringify({ ...record(), timestamp: now.toISOString(), sessionId: id }));
  await send(clear, 0, 'SENT a1\n', 2);
  expect(chains()[0]?.args).toContain('/clear');
  expect(chains()[1]?.args).toContain('paste-buffer');
  expect(deps.now().getTime() - now.getTime()).toBe(1000);
});

it.each([true, false])('keeps the worker inbox files after a clear attempt, confirmed: %s', async (confirmed) => {
  const { deps, send } = fixture({ rows: (_list, count) => confirmed && count > 0 ? [{ sessionId: nextId }] : [{}] });
  const inbox = `${cwd}/.factory/workers/a1/inbox`;
  const assignment = `${inbox}/assignment.md`;
  const resume = `${inbox}/resume.md`;
  deps.seed(assignment, 'the task');
  deps.seed(resume, 'what is done and what is next');

  if (confirmed) await send(clear, 0, 'SENT a1\n', 2);
  else await send(clear, 1, uncleared);

  expect(deps.files.get(assignment)).toBe('the task');
  expect(deps.files.get(resume)).toBe('what is done and what is next');
});

it('finds idle after a failed list read without a second clear or send', async () => {
  await fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }]
    : list === 2 ? null : [{ status: list === 1 ? 'busy' : 'idle' }] }).send(clear, 0, 'SENT a1\n', 2);
});

it('does not clear when the session list still fails at the end of the idle wait', async () => {
  const { send, deps } = fixture({ rows: (list) => list < 27 ? [{ status: 'busy' }] : null });
  await send(clear, 3, 'NOT SENT a1: cannot read the session list\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBe(29_000);
});

it('ends the idle wait at once when the session ends', async () => {
  const { send, deps } = fixture({ rows: (list) => list === 2 ? null : [{ status: 'busy', pid: list === 1 ? 4101 : 4102 }] });
  await send(clear, 3, 'NOT SENT a1: the session ended\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBe(2_000);
});

it('never clears a session that stays busy', async () => {
  const { send, deps } = fixture({ rows: () => [{ status: 'busy' }] });
  await send(clear, 3, 'NOT SENT a1: the session is still busy\n', 0);
  expect(deps.now().getTime() - now.getTime()).toBe(29_000);
});

it('clears a session that becomes idle near the end of the wait', async () => {
  const { send, deps } = fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }] : [{ status: list < 26 ? 'busy' : 'idle' }] });
  await send(clear, 0, 'SENT a1\n', 2);
  expect(deps.now().getTime() - now.getTime()).toBe(25_000);
});

it.each([['failed', null], ['empty', []]] as const)('reads the list again after a %s list that follows the clear', async (_case, rows) => {
  let readsAfterClear = 0;
  await fixture({ rows: (_list, count) => {
    if (count === 0) return [{}];
    readsAfterClear += 1;
    return readsAfterClear === 1 ? rows : [{ sessionId: nextId }];
  } }).send(clear, 0, 'SENT a1\n', 2);
});

it('without a new session ID, does not type the text and stops after ten looks', async () => {
  const { send, deps } = fixture();
  await send(clear, 1, uncleared);
  expect(deps.now().getTime() - now.getTime()).toBe(9_000);
});

it('finds the new session nine seconds after the clear', async () => {
  const { send, deps } = fixture({ rows: () => [{ sessionId: deps.now().getTime() - now.getTime() < 9_000 ? id : nextId }] });
  await send(clear, 0, 'SENT a1\n', 2);
  expect(deps.now().getTime() - now.getTime()).toBe(9_000);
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

it('does not clear when a shell is in front of the session at the end of the wait', async () => {
  await fixture({ rows: (list) => list === 1 ? [{ status: 'busy' }] : [{ stat: 'S' }] })
    .send(clear, 3, 'NOT SENT a1: the session is not in front\n', 0);
});

it('does not clear when the pane shows a dialog', async () => {
  await fixture({ tmuxFault: 'choices' }).send(clear, 3,
    'NOT SENT a1: the pane %1 shows a dialog or a text that looks like one. Look at pane %1 and answer the dialog there. Then try again.\n', 0);
});

it('does not clear while the session waits for an answer, and names the pane', async () => {
  const { send, deps } = fixture({ rows: () => [{ status: 'waiting' }] });
  await send(clear, 3, 'NOT SENT a1: the session waits for an answer in pane %1\n', 0);
  expect(deps.sleeps).toHaveLength(29);
});

it('reports a proven clear but no text when a shell is in front of the new session', async () => {
  const { send, chains } = fixture({ rows: (_list, count) => count === 0 ? [{}] : [{ sessionId: nextId, stat: 'S' }] });
  await send(clear, 1, cleared);
  expect(chains()[0]?.args).toContain('/clear');
});

it('reports unconfirmed text after a proven clear if the keys went but no record follows', async () => {
  const { send } = fixture({ rows: (_list, count) => count === 0 ? [{}] : [{ sessionId: nextId }], proof: () => [] });
  await send(clear, 1, 'UNCONFIRMED a1: no arrival record. Do not send again. Run "factory look a1"\n', 2);
});

it('keeps the receipt line in quiet mode', async () => {
  await fixture().send(['a1', text, '--quiet']);
});

it('reports a flag error as JSON without echo of the input', async () => {
  await fixture().send(['a1', '--secret-text', '--json'], 2, '{\n  "schema": "factory.send/v1",\n  "status": "not-sent",\n  "reason": "invalid flags. Put -- before a text that starts with a dash. Run \\"factory send --help\\"",\n  "pane": null\n}\n', 0);
});

const filePointer = (path: string) => `Read ${path} and do what it says.`;
const userTasks = `${home}/.local/state/factory/tasks/`;
const taskPathOf = (input: string | undefined) => input?.match(/^Read (.*) and do what it says\.$/)?.[1] ?? '';
const pointerProof = (_read: number, input: string | undefined) => [record(input)];

it('saves the exact input in the worker inbox before it types the pointer', async () => {
  const stdin = 'Count the boxes.\n';
  const { deps, send, chains, filesAtEnter } = fixture({ stdin, proof: pointerProof, workers: ['%1|4101|0|a1', '%2|4102|0|a2'] });
  seedConfig(deps, cwd);
  await send(['%1', '--file', '-'], 0, 'SENT %1\n');
  const path = taskPathOf(chains()[0]?.input);
  expect(path).toMatch(/^\/placeholder\/project\/\.factory\/workers\/a1\/inbox\/task-.+\.txt$/);
  expect(filesAtEnter[0]?.get(path)).toBe(stdin);
  expect(deps.modes.get(path)).toBe(0o600);
  expect(chains()[0]?.input).toBe(filePointer(path));
});

describe('from the folder that a factory cloned its project from', () => {
  const factory = '/placeholder/factory';
  const clone = `${factory}/project`;
  const origin = 'https://github.com/acme/project.git';
  const cloned = (options: Options) => {
    const made = fixture({ ...options, git: gitHandler({ repos: { [cwd]: { origin }, [clone]: { origin } } }).handler });
    seedConfig(made.deps, factory);
    for (const dir of [`${cwd}/.git`, `${clone}/.git`]) made.deps.seedDir(dir);
    registerRoot(made.deps, factory, 'demo', [clone]);
    return made;
  };

  it('names the factory for a short worker ID', async () => {
    const { deps, send } = cloned({ rows: () => [{ name: 'demo_a1' }] });
    await send();
    expect(deps.warned).toEqual([`This folder is a project of the factory folder ${factory}. The command uses that factory.`]);
  });

  it.each([
    ['a pane that gets a task file', ['%1', 'One.\nTwo.'], [{ name: 'foreign' }], 'SENT %1\n'],
    ['an exact name that ends another name', ['foreign', text], [{ name: 'foreign' }, { name: 'x_foreign', pid: 4102, pane: '%2' }], 'SENT foreign\n'],
  ])('names no factory for %s, because the session is not from it', async (_name, args, rows, out) => {
    const { deps, send } = cloned({ rows: () => rows, proof: pointerProof });
    await send(args, 0, out);
    expect(deps.warned).toEqual([]);
  });
});

it('accepts a slow pipe on standard input', async () => {
  const input = new PassThrough();
  const stdin = process.stdin;
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const { send, filesAtEnter, chains } = fixture({ readStdin: createNodeDeps().readStdin, proof: pointerProof });
    const run = send(['%1', '--file', '-'], 0, 'SENT %1\n');
    input.write('Count the boxes.\n');
    await vi.advanceTimersByTimeAsync(3000);
    input.end('Count the lids.\n');
    await run;
    expect(filesAtEnter[0]?.get(taskPathOf(chains()[0]?.input))).toBe('Count the boxes.\nCount the lids.\n');
  } finally {
    vi.useRealTimers();
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  }
});

it('uses the user state folder when a session has a worker name but no worker pane', async () => {
  const { deps, send, chains } = fixture({ rows: () => [{ name: 'demo_a1' }], proof: pointerProof, workers: ['%2|4102|0|a2'] });
  seedConfig(deps, cwd);
  await send(['%1', '!Count the boxes.'], 0, 'SENT %1\n');
  expect(taskPathOf(chains()[0]?.input)).toMatch(/^\/placeholder\/user\/\.local\/state\/factory\/tasks\/task-.+\.txt$/);
});

it.each([
  '  !not a prompt', 'one\ntwo', 'one\u001btwo', 'one\u2028two', 'one\t', 'x'.repeat(4001),
])('types only a file pointer for a task, case %#', async (input) => {
  const { send, chains, filesAtEnter } = fixture({ proof: pointerProof });
  await send(['a1', input]);
  const path = taskPathOf(chains()[0]?.input);
  expect(path.startsWith(userTasks)).toBe(true);
  expect(filesAtEnter[0]?.get(path)).toBe(input);
});

it('types a short plain line from standard input without a task file', async () => {
  const { deps, send, chains } = fixture({ stdin: text });
  await send(['a1', '--file', '-']);
  expect(chains()[0]?.input).toBe(text);
  expect([...deps.files.keys()]).toEqual([]);
});

it('sends a pointer after the clear, not the task contents', async () => {
  const { send, chains, filesAtEnter } = fixture({
    rows: (_list, count) => count === 0 ? [{}] : [{ sessionId: nextId }], proof: pointerProof,
  });
  await send(['a1', '!Count the boxes.', '--clear'], 0, 'SENT a1\n', 2);
  expect(chains()[0]?.args).toContain('/clear');
  expect(filesAtEnter[0]?.get(taskPathOf(chains()[1]?.input))).toBe('!Count the boxes.');
});

it('keeps the task and types nothing if the session leaves the front after the save', async () => {
  const stdin = 'One\ntwo';
  const { deps } = fixture({ stdin, rows: () => [{ stat: deps.files.size === 0 ? 'S+' : 'S' }] });
  const sink = captureSink();
  const exit = await runCli(['send', 'a1', '--file', '-'], deps, sink);
  const [path = ''] = deps.files.keys();
  expect(deps.files.get(path)).toBe(stdin);
  expect(keyCalls(deps)).toEqual([]);
  expect(exit).toBe(3);
  expect(sink.out.join('')).toBe(`NOT SENT a1: the session is not in front\nTask file: ${path}\n`);
});

it('keeps a task from standard input and gives its path when the target does not exist', async () => {
  const stdin = 'One\ntwo';
  const { deps, chains } = fixture({ stdin, rows: () => [] });
  const sink = captureSink();
  expect(await runCli(['send', 'missing', '--file', '-'], deps, sink)).toBe(2);
  const [path = ''] = deps.files.keys();
  expect(path.startsWith(userTasks)).toBe(true);
  expect(deps.files.get(path)).toBe(stdin);
  expect(sink.out.join('')).toBe(`NOT SENT missing: no session matches\nTask file: ${path}\n`);
  expect(chains()).toEqual([]);
});

it.each(['mode', 'chain'] as const)('prints the full saved path with --quiet after a %s failure', async (tmuxFault) => {
  const stateHome = `/placeholder/${'long/'.repeat(60)}state`;
  const { deps } = fixture({ stateHome, tmuxFault });
  const sink = captureSink();
  expect(await runCli(['send', 'a1', '!Count the boxes.', '--quiet'], deps, sink)).toBe(tmuxFault === 'mode' ? 3 : 1);
  const [path = ''] = deps.files.keys();
  expect(path.startsWith(`${stateHome}/factory/tasks/`)).toBe(true);
  expect(sink.out.join('')).toContain(`Task file: ${path}\n`);
});

it.each(['demo', 'demo_a1'])('queues /compact in its own %s pane without a prompt or proof of completion', async (name) => {
  const { send, chains, deps, reads } = fixture({ ownPane: '%1', tmuxFault: 'no-box', rows: () => [{ name, status: 'busy' }] });
  await send(['%1', '--compact'], 0, 'QUEUED %1: /compact keys sent to the pane.\n');
  expect(chains()[0]?.args).toContain('/compact');
  expect(deps.now()).toEqual(now);
  expect(reads()).toBe(0);
});

it('waits for an idle target and reports only that the compact keys went to the pane', async () => {
  const { send, chains, deps } = fixture({ rows: (reads) => [{ status: reads === 1 ? 'busy' : reads === 2 ? 'waiting' : 'idle' }] });
  await send(['a1', '--compact'], 0, 'SENT a1: /compact keys sent to the pane.\n');
  expect(chains()[0]?.args).toContain('/compact');
  expect(deps.now().getTime() - now.getTime()).toBe(2000);
});

const endedTurn = JSON.stringify({
  sessionId: id, timestamp: now.toISOString(), type: 'assistant',
  message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
});

it('compacts a busy target at its prompt after the turn ends', async () => {
  const { send, chains, deps } = fixture({ rows: () => [{ status: 'busy' }] });
  deps.seed(pathOf(id), endedTurn);
  await send(['a1', '--compact'], 0, 'SENT a1: /compact keys sent to the pane.\n');
  expect(chains()[0]?.args).toContain('/compact');
  expect(deps.sleeps).toEqual([]);
});

it('does not compact when another turn starts before the keys', async () => {
  const { send, deps } = fixture({ rows: (list) => {
    if (list === 2) deps.seed(pathOf(id), `${endedTurn}\n${JSON.stringify({ sessionId: id, timestamp: now.toISOString(), ...record() })}`);
    return [{ status: 'busy' }];
  } });
  deps.seed(pathOf(id), endedTurn);
  await send(['a1', '--compact'], 3, 'NOT SENT a1: the session is not idle\n', 0);
  expect(deps.sleeps).toEqual([]);
});

it.each(['busy', 'shell'])('never clears a session with background work in the state %s', async (status) => {
  const { send, deps } = fixture({ rows: () => [{ status }] });
  deps.seed(pathOf(id), endedTurn);
  await send(clear, 3, 'NOT SENT a1: background work still runs in the session\n', 0);
  expect(deps.sleeps).toHaveLength(29);
});

it('clears once after the background work ends', async () => {
  const { send, deps } = fixture({ rows: (list, count) => count > 0 ? [{ sessionId: nextId }] : [{ status: list < 4 ? 'shell' : 'idle' }] });
  await send(clear, 0, 'SENT a1\n', 2);
  expect(deps.now().getTime() - now.getTime()).toBe(3000);
});

it.each([
  ['waiting', 'the session waits for an answer in pane %1'],
  ['busy', 'the session is still busy'], ['shell', 'background work still runs in the session'], ['unknown', 'the session is not idle'],
])('does not clear a session that changes to %s before the keys', async (status, reason) => {
  const { send, deps } = fixture({ rows: (list) => [{ status: list === 1 ? 'idle' : status }] });
  await send(clear, 3, `NOT SENT a1: ${reason}\n`, 0);
  expect(deps.sleeps).toEqual([]);
});

it('never clears a session with an unknown state', async () => {
  const { send, deps } = fixture({ rows: () => [{ status: 'later-state' }] });
  await send(clear, 3, 'NOT SENT a1: the session is not idle\n', 0);
  expect(deps.sleeps).toHaveLength(29);
});

it('compacts at the prompt while a background command runs', async () => {
  const { send, chains, deps } = fixture({ rows: () => [{ status: 'shell' }] });
  await send(['a1', '--compact'], 0, 'SENT a1: /compact keys sent to the pane.\n');
  expect(chains()[0]?.args).toContain('/compact');
  expect(deps.now()).toEqual(now);
});

it.each(['busy', 'waiting', 'unknown'])('does not compact a remote target that changes to %s before the keys', async (status) => {
  const { send } = fixture({ rows: (reads) => [{ status: reads === 1 ? 'idle' : status }] });
  await send(['a1', '--compact'], 3, 'NOT SENT a1: the session is not idle\n', 0);
});

it('queues text only after compact in its own busy pane and reports both results', async () => {
  const { send, chains } = fixture({ ownPane: '%1', rows: () => [{ status: 'busy' }], proof: () => [enqueue(text)] });
  await send(['%1', text, '--compact'], 0, 'QUEUED %1: /compact keys sent to the pane.\nQUEUED %1\n', 2);
  const [compact, body] = chains();
  expect(compact?.args).toContain('/compact');
  expect(body?.input).toBe(text);
});

it('sends no compact keys if a dialog opens during the last session read', async () => {
  let screen = recordedScreen('numbered');
  const { send, deps } = fixture({ screen: () => screen, rows: (list) => {
    if (list === 2) screen = recordedScreen('permission');
    return [{}];
  } });
  await send(['a1', '--compact'], 3,
    'NOT SENT a1: the pane %1 shows a dialog or a text that looks like one. Look at pane %1 and answer the dialog there. Then try again.\n', 0);
  expect(keyCalls(deps)).toEqual([]);
});

it('reports the compact but sends no text keys if a dialog opens before the text', async () => {
  let screen = recordedScreen('numbered');
  const { send, deps, chains } = fixture({ screen: () => screen, rows: (_list, count) => {
    if (count === 1) screen = recordedScreen('permission');
    return [{}];
  } });
  await send(['a1', text, '--compact'], 3,
    'SENT a1: /compact keys sent to the pane.\nNOT SENT a1: the pane %1 shows a dialog or a text that looks like one. Look at pane %1 and answer the dialog there. Then try again.\n');
  expect(chains()[0]?.args).toContain('/compact');
  expect(keyCalls(deps)).toEqual(chains());
  expect(deps.calls.some(({ args }) => args.includes('paste-buffer'))).toBe(false);
});

it('does not type the task after an unconfirmed compact and reports its saved path in JSON', async () => {
  const { deps, chains } = fixture({ tmuxFault: 'chain' });
  const sink = captureSink();
  expect(await runCli(['send', 'a1', '!Count the boxes.', '--compact', '--json'], deps, sink)).toBe(1);
  const [path = ''] = deps.files.keys();
  expect(path.startsWith(userTasks)).toBe(true);
  expect(chains()).toHaveLength(1);
  expect(chains()[0]?.args).toContain('/compact');
  expect(JSON.parse(sink.out.join(''))).toMatchObject({ status: 'compact-unconfirmed', taskFile: path });
});

it('explains the ID and the effects of this command', async () => {
  const sink = captureSink();
  expect(await runCli(['send', '--help'], fixture().deps, sink)).toBe(0);
  const help = sink.out.join('');
  expect(help).toContain('Usage: factory send ID ["text"] [--file F] [--clear | --compact]');
  expect(help).toContain('use - to read standard input');
  expect(help).toContain('The result does not tell you when compact ends.');
  expect(help).toContain('ID is a pane ID, an exact session name, or a short worker name.');
  expect(help).toContain('C-u deletes a half-typed text in the pane.');
  expect(help).toContain('--clear does not check pushed work or resume notes.');
  expect(help).toContain('$() and backticks in the text run in the shell of the caller.');
  expect(help).toContain('The session treats the text as text from its user.');
});

describe('a draft in the input box that the keys delete', () => {
  const draft = 'half a thought';
  /** The cursor after the last typed character, as Claude Code draws it. */
  const cursor = '\u001b[7m \u001b[0m';
  const atEnd = (words = draft) => draftScreen(`${words}${cursor}`);
  const deleted = (words = draft) => `Deleted the draft in the input box of %1: ${words}\n`;
  const maybe = (words = draft) => `The draft in the input box of %1 may be deleted: ${words}\n`;
  const sends = (styled: string | null, out: string, options: Options = {}) =>
    fixture({ styled: () => styled, ...options }).send(['a1', text], 0, `SENT a1\n${out}`);
  const oldDraft = 'UNCONFIRMED a1: an old draft went with the text. Do not send again. Run "factory look a1"\n';

  it('is named with the pane and its text', async () => {
    await sends(atEnd(), deleted());
  });

  it('is read once, before the check of the mode and the last screen check, which stands directly before the keys', async () => {
    const { send, deps } = fixture({ styled: () => atEnd() });
    await send(['a1', text], 0, `SENT a1\n${deleted()}`);
    const tmux = deps.calls.filter(({ command }) => command === 'tmux');
    expect(tmux.filter(isStyledRead).map(({ args }) => args)).toEqual([['capture-pane', '-e', '-p', '-t', '%1']]);
    const keys = tmux.findIndex(({ args }) => args.includes('paste-buffer'));
    expect(tmux.slice(keys - 3, keys).map(({ args }) => args.slice(0, -1))).toEqual([
      ['capture-pane', '-e', '-p', '-t'], ['display-message', '-p', '-t', '%1'], ['capture-pane', '-p', '-t'],
    ]);
  });

  it('is in the JSON document', async () => {
    await fixture({ styled: () => atEnd() }).send(['a1', text, '--json'], 0,
      '{\n  "schema": "factory.send/v1",\n  "status": "sent",\n  "reason": null,\n  "pane": "%1",\n' +
      '  "drafts": [\n    {\n      "text": "half a thought",\n      "deleted": true\n    }\n  ]\n}\n');
  });

  it('is named with --quiet too', async () => {
    await fixture({ styled: () => atEnd() }).send(['a1', text, '--quiet'], 0, `SENT a1\n${deleted()}`);
  });

  it.each([
    ['nothing', ''],
    ['only the cursor', cursor],
    ['a dim hint', '\u001b[2mTry "edit a file"\u001b[0m'],
    ['a dim hint with the cursor on its first character', '\u001b[7mT\u001b[0;2mry "edit a file"\u001b[0m'],
  ])('is not claimed for a box that holds %s', async (_case, rest) => {
    await sends(draftScreen(rest), '');
  });

  it('is not claimed for a dim hint that takes two rows', async () => {
    await sends(boxed(promptLine('\u001b[7mT\u001b[0;2mry "edit a file" or ask'), '  what the code does\u001b[0m'), '');
  });

  it.each([
    ['before the cursor and a dim suggestion', 'fix the\u001b[7m \u001b[27m\u001b[2mtests\u001b[0m', 'fix the'],
    ['before the cursor on the first character of a suggestion', 'fix \u001b[7mt\u001b[0;2mests\u001b[0m', 'fix'],
    ['before a space and the cursor', `fix the ${cursor}`, 'fix the'],
    ['in wide characters', `\u6771\u4eac${cursor}`, '\u6771\u4eac'],
    ['in a colour whose numbers are not attributes', `\u001b[38;2;2;7;2mred words\u001b[39m${cursor}`, 'red words'],
    ['after a dim style that ended', `\u001b[2m\u001b[22mplain words${cursor}`, 'plain words'],
  ])('is named as deleted when it stands %s', async (_case, rest, words) => {
    await sends(draftScreen(rest), deleted(words));
  });

  it.each([
    ['the cursor on its one character', '\u001b[7my\u001b[0m', 'y'],
    ['the cursor in its middle', 'ab\u001b[7mc\u001b[27mde', 'abcde'],
    ['the cursor on its last character', 'ab\u001b[7mc\u001b[0m', 'abc'],
    ['no cursor', 'plain words', 'plain words'],
  ])('is named as maybe deleted for %s', async (_case, rest, words) => {
    await sends(draftScreen(rest), maybe(words));
  });

  const long = 'count the boxes in the store room and then write the count in the list of the week, '.repeat(2).slice(0, 153).trim();

  it.each([
    ['wraps', boxed(promptLine(long.slice(0, 77)), `  ${long.slice(78)}${cursor}`), `${long.slice(0, 77)} ${long.slice(78)}`],
    ['has two lines', boxed(promptLine('first line'), `  second line${cursor}`), 'first line second line'],
    ['has an empty line', boxed(promptLine('first line'), '', `  third${cursor}`), 'first line third'],
    ['starts with an empty line', boxed(promptLine(''), `  second${cursor}`), 'second'],
    ['ends with an empty line', boxed(promptLine('first'), `  ${cursor}`), 'first'],
  ])('is named whole, as maybe deleted, when it %s', async (_case, styled, words) => {
    await sends(styled, maybe(words));
  });

  it('is named up to the length limit of a typed line', async () => {
    await sends(atEnd('x'.repeat(4_100)), deleted('x'.repeat(4_000)));
  });

  it.each([
    ['no input box', 'first\n$ '],
    ['a read that fails', null],
  ])('is not claimed for %s, and the text is sent', async (_case, styled) => {
    await sends(styled, '');
  });

  it('is named as maybe deleted when it went with the text', async () => {
    await fixture({ styled: () => atEnd(), proof: () => [record(`${draft}${text}`)] })
      .send(['a1', text], 1, `${oldDraft}${maybe()}`);
  });

  it('is not claimed when no keys went', async () => {
    await fixture({ styled: () => atEnd(), tmuxFault: 'choices' }).send(['a1', text], 3,
      'NOT SENT a1: the pane %1 shows a dialog or a text that looks like one. Look at pane %1 and answer the dialog there. Then try again.\n', 0);
  });

  it('is named when the keys fail and the clean-up clears the line', async () => {
    await fixture({ styled: () => atEnd(), tmuxFault: 'chain' }).send(['a1', text], 1,
      `UNCONFIRMED a1: tmux load-buffer failed (exit code 1); the input line of pane %1 was cleared, with any draft in it. Do not send again. Run "factory look a1"\n${deleted()}`);
  });

  it('is named as maybe deleted when the keys and the clean-up fail', async () => {
    let screens = 0;
    await fixture({ styled: () => atEnd(), tmuxFault: 'chain',
      screen: () => { screens += 1; return screens === 1 ? recordedScreen('numbered') : '❯ 1. Yes\n  2. No'; } }).send(['a1', text], 1,
      'UNCONFIRMED a1: tmux load-buffer failed (exit code 1); the input line of pane %1 may still hold text. Do not send again. Run "factory look a1"\n' +
      maybe());
  });

  const clearedRows: Options['rows'] = (_list, count) => count > 0 ? [{ sessionId: nextId }] : [{}];

  it.each([
    ['both sends find one', ['first draft', 'second draft'], `${deleted('first draft')}${deleted('second draft')}`],
    ['only the second send finds one', ['', 'second draft'], deleted('second draft')],
  ])('is one line for each with --clear when %s', async (_case, drafts, lines) => {
    await fixture({ rows: clearedRows, styled: (read) => atEnd(drafts[read - 1] ?? '') })
      .send(['a1', text, '--clear'], 0, `SENT a1\n${lines}`, 2);
  });

  it('is named when the clear has no proof and the text is not sent', async () => {
    await fixture({ styled: () => atEnd() }).send(['a1', text, '--clear'], 1,
      `CLEAR UNCONFIRMED a1, text NOT SENT: no new session after /clear. Run "factory look a1" before you send again.\n${deleted()}`);
  });

  it('is named when the session is cleared and the text is not sent', async () => {
    await fixture({ rows: (_list, count) => count === 0 ? [{}] : [{ sessionId: nextId, stat: 'S' }], styled: () => atEnd() })
      .send(['a1', text, '--clear'], 1, `CLEARED a1, text NOT SENT. Run "factory look a1" before you send again without --clear\n${deleted()}`);
  });

  it('is named with --compact and no text', async () => {
    await fixture({ styled: () => atEnd() })
      .send(['a1', '--compact'], 0, `SENT a1: /compact keys sent to the pane.\n${deleted()}`);
  });

  it('of two lines is named as maybe deleted with --compact', async () => {
    await fixture({ styled: () => boxed(promptLine('first line'), `  second line${cursor}`) })
      .send(['a1', '--compact'], 0, `SENT a1: /compact keys sent to the pane.\n${maybe('first line second line')}`);
  });

  it('is one line for each of the two sends with --compact and a text', async () => {
    await fixture({ styled: (read) => atEnd(read === 1 ? draft : 'later words') })
      .send(['a1', text, '--compact'], 0, `SENT a1: /compact keys sent to the pane.\nSENT a1\n${deleted()}${deleted('later words')}`, 2);
  });

  it('is named in the own pane of the caller', async () => {
    await fixture({ ownPane: '%1', rows: () => [{ status: 'busy' }], styled: () => atEnd() })
      .send(['%1', '--compact'], 0, `QUEUED %1: /compact keys sent to the pane.\n${deleted()}`);
  });
});
