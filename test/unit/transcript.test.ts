import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ok } from '../../src/core/result.js';
import { failure } from '../../src/cli/errors.js';
import { findConversation, readArrival, readLastAnswer } from '../../src/sessions/transcript.js';
import { createFakeDeps } from '../helpers/fake-deps.js';

const id = '00000000-0000-4000-8000-000000000001';
const session = { sessionId: id, cwd: '/placeholder/project' };
const base = '/placeholder/user/.claude/projects/-placeholder-project';
const path = `${base}/${id}.jsonl`;
const fixture = readFileSync(new URL('../fixtures/claude/transcript.jsonl', import.meta.url), 'utf8');
const stamp = '2026-12-25T10:00:05.000Z';
const typedAt = Date.parse(stamp);
const text = 'Then count the lids.';
const wrapped = '<pasted_content id="0a0a">\nThen count the lids.\n</pasted_content id="0a0a">';

const withFile = (body?: string) => {
  const deps = createFakeDeps({ env: { HOME: '/placeholder/user' } });
  if (body !== undefined) deps.seed(path, body);
  return deps;
};
const line = (row: object): string => `${JSON.stringify(row)}\n`;
const head = { sessionId: id, timestamp: stamp, isSidechain: false };
const user = { ...head, type: 'user', message: { role: 'user', content: text } };
const attachment = { ...head, type: 'attachment', attachment: { type: 'queued_command', prompt: text, humanTurn: true, origin: { kind: 'human' } } };
const queue = { ...head, type: 'queue-operation', operation: 'enqueue', content: text };
const assistant = { ...head, type: 'assistant', message: {
  role: 'assistant', content: [{ type: 'text', text: 'Count complete.' }], stop_reason: 'end_turn',
  usage: { input_tokens: 2, cache_read_input_tokens: 40, cache_creation_input_tokens: 8 },
} };

describe('the latest answer', () => {
  it('reads the answer, UTC time, end of the turn and all input tokens from the fixture', async () => {
    expect(await readLastAnswer(withFile(fixture), session)).toEqual({ ok: true, value: {
      answer: { text: 'There are 12 boxes. There are 11 lids.', atMs: 1798192832000 }, turnEnded: true, contextTokens: 42000,
      question: null,
    } });
  });

  it('skips a bad line and a newer subagent answer', async () => {
    const newer = { ...assistant, isSidechain: true, message: { ...assistant.message, content: [{ type: 'text', text: 'Subagent answer.' }] } };
    const got = await readLastAnswer(withFile(`${line(assistant)}broken json\n${line(newer)}`), session);
    expect(got).toMatchObject({ ok: true, value: { answer: { text: 'Count complete.' }, turnEnded: true, contextTokens: 50 } });
  });

  it('sees a question from the last assistant record, apart from the last answer text', async () => {
    const ask = { ...assistant, message: { ...assistant.message, content: [{
      type: 'tool_use', name: 'AskUserQuestion', input: { questions: [{ question: 'Which box?' }] },
    }] } };
    const deps = withFile(`${line(assistant)}${line(ask)}`);
    expect(await readLastAnswer(deps, session)).toMatchObject({ ok: true, value: { answer: { text: 'Count complete.' }, question: 'Which box?' } });
  });

  it('does not call a turn ended when newer input has no answer yet', async () => {
    const tool = { ...assistant, message: { ...assistant.message, stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: {} }],
      usage: { input_tokens: 60 } } };
    const result = { ...head, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '12' }] } };
    const ended = { ok: true, value: { answer: { text: 'Count complete.' }, turnEnded: true, contextTokens: 50 } };
    expect(await readLastAnswer(withFile(line(assistant)), session)).toMatchObject(ended);
    for (const [newer, contextTokens] of [[line(user), 50], [line(attachment), 50], [line(tool), 60], [`${line(tool)}${line(result)}`, 60]] as const) {
      expect(await readLastAnswer(withFile(`${line(assistant)}${newer}`), session)).toMatchObject({
        ok: true, value: { answer: { text: 'Count complete.' }, turnEnded: false, contextTokens },
      });
    }
  });

  it('takes no context size from a record with zero counts', async () => {
    const own = { ...assistant, message: { ...assistant.message, content: [{ type: 'text', text: 'Program error.' }], usage: { input_tokens: 0 } } };
    expect(await readLastAnswer(withFile(line(own)), session)).toMatchObject({ ok: true, value: { answer: { text: 'Program error.' }, contextTokens: null } });
  });

  it('drops the cut first line, then retries with the larger size', async () => {
    const deps = withFile();
    const read = vi.spyOn(deps.fs, 'readTail')
      .mockResolvedValueOnce(ok({ text: line(assistant), cut: true }))
      .mockResolvedValueOnce(ok({ text: line(assistant), cut: false }));
    expect(await readLastAnswer(deps, session)).toMatchObject({ ok: true, value: { answer: { text: 'Count complete.' } } });
    expect(read.mock.calls).toEqual([[path, 262144], [path, 1048576]]);
  });

  it('returns unknown after two reads with no answer text', async () => {
    const deps = withFile(line(user));
    const read = vi.spyOn(deps.fs, 'readTail');
    expect(await readLastAnswer(deps, session)).toEqual({ ok: true, value: { answer: null, turnEnded: false, contextTokens: null, question: null } });
    expect(read.mock.calls).toEqual([[path, 262144], [path, 1048576]]);
  });

  it('makes no path for a non-UUID session id', async () => {
    const deps = withFile(line(assistant));
    const read = vi.spyOn(deps.fs, 'readTail');
    expect(await readLastAnswer(deps, { ...session, sessionId: '../another' })).toEqual({ ok: true, value: { answer: null, turnEnded: false, contextTokens: null, question: null } });
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the moved config folder and the project key of the working folder', async () => {
    const deps = createFakeDeps({ env: { HOME: '/placeholder/user', CLAUDE_CONFIG_DIR: '/placeholder/moved' } });
    deps.seed(path, '');
    deps.seed(`/placeholder/moved/projects/-placeholder--work-copy-a-b/${id}.jsonl`, line(assistant));
    expect(await readLastAnswer(deps, { ...session, cwd: '/placeholder/.work-copy/a_b' })).toMatchObject({
      ok: true, value: { answer: { text: 'Count complete.' } },
    });
  });

  it('never uses the home folder when CLAUDE_CONFIG_DIR is relative', async () => {
    const deps = createFakeDeps({ env: { HOME: '/placeholder/user', CLAUDE_CONFIG_DIR: 'relative' } });
    deps.seed(path, line(assistant));
    const read = vi.spyOn(deps.fs, 'readTail');
    expect(await readLastAnswer(deps, session)).toEqual({ ok: true, value: { answer: null, turnEnded: false, contextTokens: null, question: null } });
    expect(read).not.toHaveBeenCalled();
  });
});

it.each(['/placeholder/café', `/placeholder/${'a'.repeat(201)}`])('reads an answer and arrival for %s', async (cwd) => {
  const deps = withFile();
  deps.seed(`/placeholder/user/.claude/projects/other-key/${id}.jsonl`, line(user) + line(assistant));
  const row = { ...session, cwd };
  expect(await readLastAnswer(deps, row)).toMatchObject({ ok: true, value: { answer: { text: 'Count complete.' } } });
  expect(await readArrival(deps, row, typedAt, text)).toEqual(ok('sent'));
});

describe('the saved conversation of a session', () => {
  const projects = '/placeholder/user/.claude/projects';
  const missing = { state: 'missing', folder: projects };

  it('finds the conversation in any project folder', async () => {
    const deps = withFile();
    deps.seed(`${projects}/-another-project/${id}.jsonl`, line(user));
    deps.seed(`${projects}/-placeholder-project/other.jsonl`, line(user));
    expect(await findConversation(deps, id)).toEqual({ state: 'found' });
  });

  it('says missing when no folder, no file or only an empty file is there', async () => {
    expect(await findConversation(withFile(), id)).toEqual(missing);
    expect(await findConversation(withFile(''), id)).toEqual(missing);
    const other = withFile();
    other.seed(`${projects}/-placeholder-project/other.jsonl`, line(user));
    expect(await findConversation(other, id)).toEqual(missing);
  });

  it.each(['openChecked', 'stat', 'listLimited'] as const)('never says missing when %s fails', async (call) => {
    const deps = withFile(line(user));
    const denied = { ...deps, fs: { ...deps.fs, [call]: async () => failure('cannot read: EACCES') } };
    expect(await findConversation(denied, id)).toEqual({ state: 'unread', reason: 'cannot read: EACCES' });
  });

  it('never says missing when the folder of Claude Code is not known', async () => {
    expect(await findConversation(createFakeDeps({ env: {} }), id)).toMatchObject({ state: 'unread' });
  });
});

describe('proof of arrival', () => {
  const proof = (row: object, typed = text) => readArrival(withFile(line(row)), session, typedAt, typed);

  it('treats a missing file as no record', async () => {
    expect(await readArrival(withFile(), session, typedAt, text)).toEqual({ ok: true, value: 'no-record' });
  });

  it('reports a different read failure as an error', async () => {
    const deps = withFile();
    deps.seedDir(path);
    expect(await readArrival(deps, session, typedAt, text)).toMatchObject({ ok: false });
  });

  it('looks further back when start records push the text out of the first read', async () => {
    const deps = withFile();
    const read = vi.spyOn(deps.fs, 'readTail')
      .mockResolvedValueOnce(ok({ text: line(assistant), cut: true }))
      .mockResolvedValueOnce(ok({ text: `${line(user)}${line(assistant)}`, cut: false }));
    expect(await readArrival(deps, session, typedAt, text)).toEqual({ ok: true, value: 'sent' });
    expect(read.mock.calls).toEqual([[path, 262144], [path, 1048576]]);
  });

  it('reads a whole file once when it has no record', async () => {
    const deps = withFile(line(assistant));
    const read = vi.spyOn(deps.fs, 'readTail');
    expect(await readArrival(deps, session, typedAt, text)).toEqual({ ok: true, value: 'no-record' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('accepts the whole text from a user at the time of the keys, with white space made equal', async () => {
    expect(await proof({ ...user, message: { ...user.message, content: ' \nThen\tcount the lids. ' } })).toEqual({ ok: true, value: 'sent' });
  });

  it('takes the attachment as proof of arrival', async () => {
    expect(await proof(attachment)).toEqual({ ok: true, value: 'sent' });
    expect(await readArrival(withFile(fixture), session, typedAt, text)).toEqual({ ok: true, value: 'sent' });
  });

  it('takes an enqueue record with the whole text as proof of a queue', async () => {
    expect(await proof(queue)).toEqual({ ok: true, value: 'queued' });
  });

  it.each([
    { ...queue, content: undefined },
    { ...queue, operation: 'dequeue' },
    { ...queue, content: 'Count the boxes.' },
    { ...queue, isSidechain: true },
    { ...user, timestamp: '2026-12-25T10:00:04.999Z' },
    { ...user, sessionId: '00000000-0000-4000-8000-000000000002' },
    { ...user, isMeta: true },
    { ...user, message: { ...user.message, content: [{ type: 'tool_result', content: text }] } },
    { ...attachment, attachment: { ...attachment.attachment, origin: { kind: 'agent' } } },
  ])('does not take a changed record as proof (%#)', async (row) => {
    expect(await proof(row)).toEqual({ ok: true, value: 'no-record' });
  });

  it('does not take a background notice as proof even when its text matches', async () => {
    const notice = '<task-notification>\n<task-id>placeholder</task-id>\n</task-notification>';
    expect(await proof({ ...queue, content: notice }, notice)).toEqual({ ok: true, value: 'no-record' });
  });

  it('reports a draft with the typed text as other text, not arrival', async () => {
    expect(await proof({ ...user, message: { ...user.message, content: `Old draft.\n${text}` } })).toEqual({ ok: true, value: 'other-text' });
  });

  it('removes one whole wrapper from each known record type', async () => {
    expect(await proof({ ...user, message: { ...user.message, content: `\n${wrapped}\n` } })).toEqual({ ok: true, value: 'sent' });
    expect(await proof({ ...attachment, attachment: { ...attachment.attachment, prompt: wrapped } })).toEqual({ ok: true, value: 'sent' });
    expect(await proof({ ...queue, content: wrapped })).toEqual({ ok: true, value: 'queued' });
  });

  it.each([
    wrapped.replace('id="0a0a">\nThen', 'id="1111">\nThen'),
    `Prefix\n${wrapped}`,
    `<pasted_content id="1111">\n${wrapped}\n</pasted_content id="1111">`,
    '<pasted_content id="0a0a">Then count the lids.</pasted_content id="0a0a">',
    `Old draft.\n${text}`,
  ])('reports a queue entry with more than the text and one whole wrapper as other text (%#)', async (content) => {
    expect(await proof({ ...queue, content })).toEqual({ ok: true, value: 'other-text' });
  });
});
