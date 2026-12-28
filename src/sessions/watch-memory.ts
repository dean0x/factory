import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { changePrivateFile, readPrivateText, userStatePathOf } from '../core/private-file.js';
import { err, ok } from '../core/result.js';
import { sessionTranscript, watchMemoryFiles } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { LiveSession } from './live.js';

const maxBytes = 1_048_576;
const panePattern = /^%[0-9]{1,10}$/;
const markState = z.enum(['seen', 'ready', 'done', 'waits']);
const answerTime = z.number().int();
const sessionId = z.string().min(1).max(128);
const questionSchema = z.object({
  statusAtMs: z.number().int().nonnegative().nullable(),
  reasonHash: z.string().regex(/^[a-f0-9]{16}$/).nullable(),
  toolIds: z.array(z.string().min(1).max(128)).max(sessionTranscript.maxWatchTools).readonly(),
  askOnly: z.boolean(),
});
const markSchema = z.object({
  state: markState,
  atMs: answerTime.nullable(),
  sessionId: z.union([sessionId, z.literal('')]),
  question: questionSchema.readonly().nullable(),
});
const keyPattern = /^(%[0-9]{1,10}|-):([1-9][0-9]{0,9})$/;
const memorySchema = z.object({
  marks: z.record(z.string().regex(keyPattern), markSchema),
  retired: z.record(sessionId, answerTime),
});
const maxRetired = 1024;
export type WatchMarkState = z.infer<typeof markState>;
export type WatchMark = Readonly<z.infer<typeof markSchema>>;
export type WatchQuestion = z.infer<typeof questionSchema>;
export interface WatchAdjustment {
  readonly before: WatchMark;
  readonly after: WatchMark;
}
type Marks = ReadonlyMap<string, WatchMark>;
export interface WatchMemory {
  readonly marks: Marks;
  readonly retired: ReadonlyMap<string, number>;
}

const sameQuestion = (a: WatchQuestion | null | undefined, b: WatchQuestion | null | undefined): boolean =>
  a === b || (a != null && b != null && a.statusAtMs === b.statusAtMs && a.reasonHash === b.reasonHash && a.askOnly === b.askOnly &&
    a.toolIds.length === b.toolIds.length && a.toolIds.every((id, index) => id === b.toolIds[index]));

export const sameWatchMark = (a: WatchMark | undefined, b: WatchMark | undefined): boolean =>
  a?.state === b?.state && a?.atMs === b?.atMs && a?.sessionId === b?.sessionId && sameQuestion(a?.question, b?.question);

export type WatchIdentity = Pick<LiveSession, 'paneId' | 'pid'>;

export const watchKey = ({ paneId, pid }: WatchIdentity): string => `${paneId ?? '-'}:${pid}`;

export const watchIdentity = (key: string): WatchIdentity | null => {
  const found = keyPattern.exec(key);
  const pane = found?.[1];
  const pid = found?.[2];
  return pane === undefined || pid === undefined ? null : { paneId: pane === '-' ? null : pane, pid: Number(pid) };
};

const serverPid = (value: string | undefined): string | undefined => {
  const match = /^[^\r\n]+,([1-9][0-9]{0,9}),[0-9]+$/.exec(value ?? '');
  const pid = match?.[1];
  return pid !== undefined && Number(pid) <= 2_147_483_647 ? pid : undefined;
};

export const hasWatchPane = (pane: string): boolean => panePattern.test(pane);

export const watchMemoryPath = (deps: Deps, pane: string, caller: number, startedAt?: number): string | null => {
  if (!hasWatchPane(pane)) return userStatePathOf(deps, watchMemoryFiles.parent(caller, startedAt));
  const server = serverPid(deps.env.TMUX);
  const id = pane.slice(1);
  return userStatePathOf(deps, watchMemoryFiles.pane(server === undefined ? id : `${server}-${id}`));
};

const parseMemory = (text: string | null): WatchMemory | null => {
  if (text === null) return null;
  const json = parseJsonText(text);
  if (!json.ok) return null;
  const parsed = memorySchema.safeParse(json.value);
  return parsed.success ? {
    marks: new Map(Object.entries(parsed.data.marks)), retired: new Map(Object.entries(parsed.data.retired)),
  } : null;
};

export const readWatchMemory = async (deps: Deps, path: string): Promise<WatchMemory | null> => {
  const read = await readPrivateText(deps, path, maxBytes);
  return read.ok ? parseMemory(read.value) : null;
};

export interface WatchUpdates {
  readonly seed: Marks | null;
  readonly seen: Marks;
  readonly adjusted: ReadonlyMap<string, WatchAdjustment>;
  readonly reports: Marks;
  readonly before: Marks;
  readonly gone: Marks;
  /** Gone rows whose answer times can follow a resumed conversation. */
  readonly retire: ReadonlySet<string>;
}

export const saveWatchMemory = async (deps: Deps, path: string, updates: WatchUpdates): Promise<CliResult<void>> => {
  const { seed, seen, adjusted, reports, before, gone, retire } = updates;
  if (seed === null && seen.size + adjusted.size + reports.size + gone.size === 0) return ok(undefined);
  const saved = await changePrivateFile(deps, path, maxBytes, async (text) => {
    const memory = parseMemory(text);
    const rows = new Map(memory?.marks);
    const retired = new Map(memory?.retired);
    for (const [key, mark] of gone) {
      if (!sameWatchMark(rows.get(key), mark)) continue;
      rows.delete(key);
      if (retire.has(key) && mark.sessionId !== '' && mark.atMs !== null) {
        const atMs = Math.max(retired.get(mark.sessionId) ?? mark.atMs, mark.atMs);
        retired.delete(mark.sessionId);
        retired.set(mark.sessionId, atMs);
      }
    }
    for (const inserts of [seed, seen]) {
      for (const [key, mark] of inserts ?? []) {
        if (!rows.has(key) && !gone.has(key)) rows.set(key, mark);
      }
    }
    for (const [key, change] of adjusted) {
      if (!gone.has(key) && sameWatchMark(rows.get(key), change.before)) rows.set(key, change.after);
    }
    for (const [key, mark] of reports) {
      if (sameWatchMark(memory?.marks.get(key), before.get(key))) rows.set(key, mark);
    }
    const next = JSON.stringify({ marks: Object.fromEntries(rows), retired: Object.fromEntries([...retired].slice(-maxRetired)) });
    return Buffer.byteLength(next) < maxBytes ? ok(`${next}\n`) : err('the watch memory is full');
  });
  return saved.ok ? saved : failure('cannot save the watch memory');
};
