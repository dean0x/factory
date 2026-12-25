import { usageError, type CliResult } from '../cli/errors.js';
import { displayLine, wrapText, type CommandOutput, type OutLine } from '../cli/output.js';
import { readNodeIdentity } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { agentSessionList, commands, flags, flagText, schemaIds } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { hasKnownTokenShape, HIDDEN_KEY } from '../safety/secrets.js';
import { listLiveSessions, liveSessionNodeId, resolveLiveSession, type LiveSession } from '../sessions/live.js';
import { readLastAnswer } from '../sessions/transcript.js';

const maxOwnLines = 17;
const maxCellChars = 100;
const maxAnswerChars = 4_000;
const { states } = agentSessionList;
const background = 'background';
const stateOrder = { [states.waiting]: 0, [states.idle]: 1, [states.unknown]: 2, [background]: 3, [states.busy]: 4 } as const;

interface LookRow {
  readonly name: string | null;
  readonly pane: string | null;
  readonly state: keyof typeof stateOrder;
  readonly atMs: number | null;
  readonly age: string | null;
  readonly tokens: number | null;
  readonly waitingFor: string | null;
  readonly question: string | null;
  readonly text: string | null;
}

interface FullAnswer {
  readonly text: string | null;
  readonly cut: boolean;
}

const cleanText = (text: string): string =>
  text.replaceAll('\r\n', '\n').split('\n').map((line) =>
    displayLine(line.replace(/[\r\t]/g, ''), line.length).replace(/\S+/gu, (word) => hasKnownTokenShape(word) ? HIDDEN_KEY : word),
  ).join('\n').trim();

const cleanCell = (text: string | null, width: number): string | null =>
  text === null ? null : displayLine(cleanText(text), width).trim() || null;

const lastSentence = (clean: string): string | null => {
  const last = clean.split(/(?<=[.!?])\s+|\n/u).at(-1) ?? '';
  return displayLine(last, maxCellChars).trimEnd() || null;
};

const fullAnswer = (clean: string): FullAnswer => clean.length <= maxAnswerChars
  ? { text: clean || null, cut: false }
  : { text: wrapText(clean, maxAnswerChars)[0] ?? null, cut: true };

const ageOf = (now: number, atMs: number | null): string | null => {
  if (atMs === null) return null;
  const seconds = Math.max(0, Math.floor((now - atMs) / 1_000));
  if (seconds >= 86_400) return `${Math.floor(seconds / 86_400)}d`;
  if (seconds >= 3_600) return `${Math.floor(seconds / 3_600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${seconds}s`;
};

const textLine = (text: string): OutLine => ({ level: 'text', text });
const tokenText = (tokens: number | null): string => tokens === null ? '-' : `${Math.round(tokens / 1_000)}k`;
const nameOf = (row: LookRow): string => row.name ?? row.pane ?? '-';
const factsOf = (row: LookRow): string => `${row.age ?? '-'} ${tokenText(row.tokens)}`;
const detailsOf = (row: LookRow): readonly (string | null)[] => row.state === states.waiting ? [row.waitingFor, row.question] : [];

const ownLine = (row: LookRow, preview: boolean): string => {
  const details = [...detailsOf(row), ...(preview ? [row.text] : [])].filter((part) => part !== null).join(' | ');
  return `${nameOf(row)} ${row.state} ${factsOf(row)}${preview || details !== '' ? ` ${details || '-'}` : ''}`;
};

const listLines = (rows: readonly LookRow[]): readonly OutLine[] => {
  if (rows.length === 0) return [textLine('No live sessions.')];
  const own = rows.filter(({ state }) => state !== background && state !== states.busy);
  const lines = own.slice(0, maxOwnLines).map((row) => textLine(ownLine(row, true)));
  const rest = own.slice(maxOwnLines);
  if (rest.length > 0) lines.push(textLine(`more: ${rest.map((row) => ownLine(row, false)).join('; ')}`));
  for (const state of [background, states.busy]) {
    const group = rows.filter((row) => row.state === state);
    if (group.length > 0) lines.push(textLine(`${state}: ${group.map((row) => `${nameOf(row)} ${factsOf(row)}`).join('; ')}`));
  }
  return lines;
};

const rowOrder = (left: LookRow, right: LookRow): number => {
  if (left.state === states.idle && right.state === states.idle) {
    return (right.atMs ?? Number.MIN_SAFE_INTEGER) - (left.atMs ?? Number.MIN_SAFE_INTEGER);
  }
  return stateOrder[left.state] - stateOrder[right.state];
};

const readRows = async (deps: Deps, sessions: readonly LiveSession[], full: boolean) => {
  const now = deps.now().getTime();
  const rows: LookRow[] = [];
  const warnings: string[] = [];
  let answer: FullAnswer | null = null;
  // The list has a fixed cap. Read one file at a time to bound memory use.
  for (const session of sessions) {
    const read = await readLastAnswer(deps, session);
    const summary = read.ok ? read.value : null;
    const clean = cleanText(summary?.answer?.text ?? '');
    const atMs = summary?.answer?.atMs ?? null;
    const row: LookRow = {
      name: cleanCell(session.name, session.name?.length ?? 0),
      pane: session.paneId,
      state: session.state === states.busy && summary?.turnEnded === true ? background : session.state,
      atMs, age: ageOf(now, atMs), tokens: summary?.contextTokens ?? null,
      waitingFor: cleanCell(session.waitingFor, maxCellChars), question: cleanCell(summary?.question ?? null, maxCellChars),
      text: lastSentence(clean),
    };
    if (!read.ok) {
      const pane = row.pane !== null && row.name !== null ? ` (${row.pane})` : '';
      warnings.push(`cannot read the session file for ${nameOf(row)}${pane}`);
    }
    rows.push(row);
    if (full) answer = fullAnswer(clean);
  }
  return { rows: rows.sort(rowOrder), warnings, answer };
};

const findSession = async (deps: Deps, sessions: readonly LiveSession[], id: string, registry: RecipeRegistry): Promise<CliResult<LiveSession>> => {
  if (sessions.some((row) => row.paneId === id || row.name === id)) return resolveLiveSession(sessions, id);
  const node = await liveSessionNodeId(deps, undefined, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry), commands.look);
  return node.ok ? resolveLiveSession(sessions, id, node.value) : node;
};

export const runLook = async (deps: Deps, ids: readonly string[], full: boolean, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const [id] = ids;
  if (ids.length > 1) return usageError('give at most one session ID');
  if (full && id === undefined) return usageError(`${flagText(flags.full)} needs a session ID`);
  const listed = await listLiveSessions(deps);
  if (!listed.ok) return listed;
  let selected = listed.value;
  if (id !== undefined) {
    const target = await findSession(deps, selected, id, registry);
    if (!target.ok) return target;
    selected = [target.value];
  }
  const { rows, warnings, answer } = await readRows(deps, selected, full);
  const lines = id === undefined ? listLines(rows) : rows.map((row) => textLine(ownLine(row, true)));
  return ok({
    lines: [
      ...lines,
      ...(answer?.text == null ? [] : [textLine(answer.text)]),
      ...(answer?.cut === true ? [textLine(`Answer cut at ${maxAnswerChars} characters.`)] : []),
    ],
    json: { schema: schemaIds.look, sessions: rows.map(({ atMs: _atMs, ...row }) => ({ ...row, ...answer })), warnings },
    warnings,
    failed: false,
  });
};
