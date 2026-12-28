import { join } from 'node:path';
import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { activeClaudeFolderOf } from '../core/paths.js';
import { ok } from '../core/result.js';
import { lastSeen, sessionTranscript } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { LiveSession } from './live.js';

type TranscriptSession = Pick<LiveSession, 'sessionId' | 'cwd'>;

export interface TranscriptSummary {
  readonly answer: { readonly text: string; readonly atMs: number } | null;
  /** True when the newest record is an answer that ended its turn. A busy session with an ended turn has only background work. */
  readonly turnEnded: boolean;
  /** The context size of the newest answer record, also when that record has no text. */
  readonly contextTokens: number | null;
  readonly question: string | null;
}

export type Arrival = 'sent' | 'queued' | 'other-text' | 'no-record';

const unknownSummary: TranscriptSummary = { answer: null, turnEnded: false, contextTokens: null, question: null };
const maxBlocks = 1024;

const fields = {
  sessionId: z.string().regex(lastSeen.sessionIdPattern),
  timestamp: z.iso.datetime({ offset: true }).transform((text) => Date.parse(text)),
  isSidechain: z.literal(false).optional(),
};
const textBlock = z.object({ type: z.literal('text'), text: z.string() });
const questionBlock = z.object({
  type: z.literal('tool_use'), name: z.literal(sessionTranscript.questionTool),
  input: z.object({ questions: z.array(z.object({ question: z.string().trim().min(1) })).min(1).max(4) }),
});
const tokenCount = z.number().int().nonnegative().max(1_000_000_000);
const usage = z.object({
  input_tokens: tokenCount,
  cache_creation_input_tokens: tokenCount.nullish(),
  cache_read_input_tokens: tokenCount.nullish(),
});
const assistantRecord = z.object({
  ...fields, type: z.literal('assistant'), message: z.object({
    role: z.literal('assistant'), content: z.array(z.unknown()).max(maxBlocks),
    stop_reason: z.string().max(64).nullish().catch(null), usage: usage.nullish().catch(null),
  }),
});
/** The records that show whose turn it is: an answer, or input that the session has not answered yet. */
const turnRecord = z.discriminatedUnion('type', [
  assistantRecord,
  z.object({
    ...fields, type: z.literal('user'), isMeta: z.boolean().optional().catch(undefined),
    message: z.object({ content: z.union([z.string(), z.array(z.unknown()).max(maxBlocks)]) }).optional().catch(undefined),
  }),
  z.object({ ...fields, type: z.literal('attachment'), attachment: z.object({ type: z.literal('queued_command') }) }),
]);

const questionOf = (content: readonly unknown[]): string | null => {
  for (const block of content) {
    const ask = questionBlock.safeParse(block);
    if (ask.success) return ask.data.input.questions[0]?.question ?? null;
  }
  return null;
};

/** A record that Claude Code writes itself, such as an error, has only zero counts. It gives no context size. */
const contextTokensOf = (counts: z.infer<typeof usage> | null | undefined): number | null => {
  if (counts == null) return null;
  return counts.input_tokens + (counts.cache_creation_input_tokens ?? 0) + (counts.cache_read_input_tokens ?? 0) || null;
};

const arrivalRecord = z.discriminatedUnion('type', [
  z.object({
    ...fields, type: z.literal('user'), isMeta: z.literal(false).optional(),
    message: z.object({ role: z.literal('user'), content: z.union([z.string(), z.array(textBlock).min(1).max(maxBlocks)]) }),
  }),
  z.object({
    ...fields, type: z.literal('attachment'), attachment: z.object({
      type: z.literal('queued_command'), prompt: z.string(),
      humanTurn: z.literal(true).optional(), origin: z.object({ kind: z.literal('human') }).optional(),
    }),
  }),
  z.object({ ...fields, type: z.literal('queue-operation'), operation: z.literal('enqueue'), content: z.string() }),
]);

const transcriptPath = async (deps: Deps, { sessionId, cwd }: TranscriptSession): Promise<string | null> => {
  if (!lastSeen.sessionIdPattern.test(sessionId)) return null;
  // The direct key applies to short paths in printable ASCII.
  if (/^\/[ -~]{0,199}$/.test(cwd)) {
    const folder = activeClaudeFolderOf(deps);
    return folder === null ? null : join(folder, sessionTranscript.projects, cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}${sessionTranscript.suffix}`);
  }
  const saved = await findConversationFile(deps, sessionId);
  return saved.state === 'found' ? saved.path : null;
};

/** What the disk holds for a session: its conversation, no conversation in `folder`, or something that this process can not read. */
type ConversationAbsent =
  | { readonly state: 'missing'; readonly folder: string }
  | { readonly state: 'unread'; readonly reason: string };

export type SavedConversation = { readonly state: 'found' } | ConversationAbsent;
type ConversationFile = { readonly state: 'found'; readonly path: string } | ConversationAbsent;

/**
 * Looks for the conversation of a session in each project folder, because the key of a project is not known for every path. Claude
 * Code writes the file at the first prompt, so a session with no prompt has none. An empty file holds no conversation. Only a full
 * search with no fault gives `missing`: any path that can not be read gives `unread`, unless another folder holds the conversation.
 */
const findConversationFile = async (deps: Deps, sessionId: string): Promise<ConversationFile> => {
  if (!lastSeen.sessionIdPattern.test(sessionId)) return { state: 'unread', reason: 'the session id is not valid' };
  const claudeFolder = activeClaudeFolderOf(deps);
  if (claudeFolder === null) return { state: 'unread', reason: 'the folder of Claude Code is not known' };
  const folder = join(claudeFolder, sessionTranscript.projects);
  const kind = await deps.fs.stat(folder);
  if (!kind.ok) return { state: 'unread', reason: kind.error.message };
  if (kind.value === null) return { state: 'missing', folder };
  const listed = await deps.fs.listLimited(folder, sessionTranscript.maxProjectFolders + 1);
  if (!listed.ok) return { state: 'unread', reason: listed.error.message };
  if (listed.value.length > sessionTranscript.maxProjectFolders) return { state: 'unread', reason: `${folder} holds too many folders` };
  let fault: string | null = null;
  for (const project of listed.value) {
    const path = join(folder, project, `${sessionId}${sessionTranscript.suffix}`);
    const file = await deps.fs.openChecked(path, { maxBytes: null });
    if (!file.ok) fault ??= file.error.message;
    else if (file.value.state === 'opened' && file.value.info.size > 0) return { state: 'found', path };
    else if (file.value.state !== 'opened' && file.value.state !== 'absent') fault ??= `cannot read ${path}: ${file.value.state}`;
  }
  return fault === null ? { state: 'missing', folder } : { state: 'unread', reason: fault };
};

export const findConversation = async (deps: Deps, sessionId: string): Promise<SavedConversation> => {
  const file = await findConversationFile(deps, sessionId);
  return file.state === 'found' ? { state: 'found' } : file;
};

interface TailLines {
  readonly lines: readonly string[];
  /** True when the file has more text before these lines. */
  readonly cut: boolean;
}

const readLines = async (deps: Deps, path: string, maxBytes: number): Promise<CliResult<TailLines | null>> => {
  const read = await deps.fs.readTail(path, maxBytes);
  if (!read.ok) return read;
  if (read.value === null) return ok(null);
  const { text, cut } = read.value;
  const lines = text.split('\n');
  return ok({ lines: cut ? lines.slice(1) : lines, cut });
};

const summaryOf = (lines: readonly string[], sessionId: string): TranscriptSummary => {
  let last: { readonly turnEnded: boolean; readonly question: string | null } | null = null;
  let contextTokens: number | null = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const json = parseJsonText(lines[index] ?? '');
    if (!json.ok) continue;
    const row = turnRecord.safeParse(json.value);
    if (!row.success || row.data.sessionId !== sessionId) continue;
    if (row.data.type !== 'assistant') {
      last ??= { turnEnded: false, question: null };
      continue;
    }
    const { content, stop_reason: stopReason, usage: counts } = row.data.message;
    last ??= { turnEnded: stopReason === sessionTranscript.turnEnd, question: questionOf(content) };
    contextTokens ??= contextTokensOf(counts);
    const text = content.flatMap((block) => {
      const part = textBlock.safeParse(block);
      return part.success ? [part.data.text] : [];
    }).join('\n').trim();
    if (text !== '') return { answer: { text, atMs: row.data.timestamp }, ...last, contextTokens };
  }
  return { ...unknownSummary, ...last, contextTokens };
};

/** Read the last answer with text. A question can be in a later record with no answer text. */
export const readLastAnswer = async (
  deps: Deps, session: TranscriptSession, knownPath?: string | null,
): Promise<CliResult<TranscriptSummary>> => {
  const path = knownPath === undefined ? await transcriptPath(deps, session) : knownPath;
  if (path === null) return ok(unknownSummary);
  const read = await readLines(deps, path, sessionTranscript.tailBytes);
  if (!read.ok) return read;
  if (read.value === null) return ok(unknownSummary);
  const summary = summaryOf(read.value.lines, session.sessionId);
  if (summary.answer !== null) return ok(summary);
  const wide = await readLines(deps, path, sessionTranscript.largerTailBytes);
  if (!wide.ok) return wide;
  return ok(wide.value === null ? unknownSummary : summaryOf(wide.value.lines, session.sessionId));
};

const toolId = z.string().min(1).max(128);
const toolUse = z.object({ type: z.literal('tool_use'), id: toolId, name: z.string().max(128) });
const toolResult = z.object({ type: z.literal('tool_result'), tool_use_id: toolId });
const taskNotice = /^<task-notification(?:\s|>)/;

export interface WatchTurn {
  readonly path: string | null;
  readonly size: number | null;
  readonly answerAtMs: number | null;
  readonly turnEnded: boolean;
  readonly askToolId: string | null;
  readonly openToolIds: readonly string[];
  readonly finishedToolIds: ReadonlySet<string>;
}

const watchFacts = (lines: readonly string[], sessionId: string) => {
  let turnEnded: boolean | null = null;
  let seekTools = true;
  let answerAtMs: number | null = null;
  let askToolId: string | null = null;
  const open = new Set<string>();
  const finishedToolIds = new Set<string>();
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const json = parseJsonText(lines[index] ?? '');
    if (!json.ok) continue;
    const row = turnRecord.safeParse(json.value);
    if (!row.success || row.data.sessionId !== sessionId) continue;
    const { data } = row;
    const ended = data.type === 'assistant' && data.message.stop_reason === sessionTranscript.turnEnd;
    turnEnded ??= ended;
    if (data.type !== 'assistant') {
      if (seekTools) {
        const content = data.type === 'user' ? data.message?.content : undefined;
        const replies = Array.isArray(content) ? content.flatMap((block) => {
          const result = toolResult.safeParse(block);
          return result.success ? [result.data.tool_use_id] : [];
        }) : [];
        for (const id of replies) finishedToolIds.add(id);
        const notice = data.type === 'user' && (data.isMeta === true || (typeof content === 'string' && taskNotice.test(content.trimStart())));
        if (replies.length === 0 && !notice) seekTools = false;
      }
    } else {
      const { content } = data.message;
      if (ended) seekTools = false;
      if (seekTools) {
        for (const block of content) {
          const use = toolUse.safeParse(block);
          if (!use.success || finishedToolIds.has(use.data.id)) continue;
          if (use.data.name === sessionTranscript.questionTool) askToolId ??= use.data.id;
          if (open.size < sessionTranscript.maxWatchTools) open.add(use.data.id);
        }
      }
      if (answerAtMs === null && content.some((block) => {
        const part = textBlock.safeParse(block);
        return part.success && part.data.text.trim() !== '';
      })) answerAtMs = data.timestamp;
    }
    if (answerAtMs !== null && !seekTools) break;
  }
  return { turnEnded: turnEnded ?? false, answerAtMs, askToolId, openToolIds: [...open], finishedToolIds };
};

/** Read only turn facts. Reuse them while the conversation path and its size stay the same. */
export const readWatchTurn = async (
  deps: Deps, session: TranscriptSession, prior?: WatchTurn,
): Promise<CliResult<WatchTurn>> => {
  const path = prior?.path ?? await transcriptPath(deps, session);
  const info = path === null ? ok(null) : await deps.fs.statInfo(path);
  if (!info.ok) return info;
  if (info.value !== null && info.value.kind !== 'file') return failure('the session path is not a file');
  const size = info.value?.size ?? null;
  if (prior?.path === path && prior.size === size) return ok(prior);
  if (path === null || size === null || size === 0) return ok({ path, size, ...watchFacts([], session.sessionId) });
  const read = await readLines(deps, path, sessionTranscript.tailBytes);
  if (!read.ok) return read;
  const facts = watchFacts(read.value?.lines ?? [], session.sessionId);
  if (facts.answerAtMs !== null || read.value?.cut !== true) return ok({ path, size, ...facts });
  const wide = await readLines(deps, path, sessionTranscript.largerTailBytes);
  return wide.ok ? ok({ path, size, ...watchFacts(wide.value?.lines ?? [], session.sessionId) }) : wide;
};

const pasteWrapper = /^<pasted_content id="([^"\r\n]+)">\r?\n([\s\S]*?)\r?\n<\/pasted_content id="\1">$/;
const equalSpace = (text: string): string => text.trim().replace(/\s+/g, ' ');

const textOf = (row: z.infer<typeof arrivalRecord>): string => {
  switch (row.type) {
    case 'queue-operation': return row.content;
    case 'attachment': return row.attachment.prompt;
    case 'user': {
      const { content } = row.message;
      return typeof content === 'string' ? content : content.map(({ text }) => text).join('\n');
    }
  }
};

const arrivalIn = (lines: readonly string[], sessionId: string, typedAtMs: number, expected: string): Arrival => {
  let proof: Arrival = 'no-record';
  for (const line of lines) {
    const json = parseJsonText(line);
    if (!json.ok) continue;
    const row = arrivalRecord.safeParse(json.value);
    if (!row.success || row.data.sessionId !== sessionId || row.data.timestamp < typedAtMs) continue;
    const raw = textOf(row.data).trim();
    const unwrapped = pasteWrapper.exec(raw)?.[2] ?? raw;
    if (taskNotice.test(unwrapped.trimStart())) continue;
    const text = equalSpace(unwrapped);
    if (row.data.type === 'queue-operation') {
      if (proof !== 'no-record') continue;
      if (text === expected) proof = 'queued';
      else if (text.includes(expected)) proof = 'other-text';
    } else if (text === expected) {
      return 'sent';
    } else if (text.includes(expected)) {
      proof = 'other-text';
    }
  }
  return proof;
};

/**
 * The record time and the time of the keys use Unix milliseconds. No proof is not a failed read. A new session writes about
 * 400 kB of start records after its first text, so a cut read with no proof looks further back once.
 */
export const readArrival = async (
  deps: Deps, session: TranscriptSession, typedAtMs: number, typedText: string,
): Promise<CliResult<Arrival>> => {
  const expected = equalSpace(typedText);
  if (expected === '' || !Number.isFinite(typedAtMs)) return ok('no-record');
  const path = await transcriptPath(deps, session);
  if (path === null) return ok('no-record');
  for (const maxBytes of [sessionTranscript.tailBytes, sessionTranscript.largerTailBytes]) {
    const read = await readLines(deps, path, maxBytes);
    if (!read.ok) return read;
    if (read.value === null) break;
    const proof = arrivalIn(read.value.lines, session.sessionId, typedAtMs, expected);
    if (proof !== 'no-record' || !read.value.cut) return ok(proof);
  }
  return ok('no-record');
};
