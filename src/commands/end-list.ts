import { tableLines, visibleLine, type OutLine } from '../cli/output.js';
import { lookForDraft } from '../comms/typing.js';
import type { Deps } from '../core/deps.js';
import { COPY_READ, headBranchOf, isWorkTreeRoot, statusOf, unpushedCountOf } from '../core/git.js';
import type { PaneRow } from '../launch/tmux.js';
import { backgroundCounts, endListWords, roles, type BackgroundKind, type StopCase } from '../names.js';
import { readBackground, type BackgroundCounts } from '../workers/background.js';
import { readOwnCoordinatorSession, readOwnLastSeen, readSessionPointer } from '../workers/last-seen.js';
import { workersWithPanes } from '../workers/lifecycle.js';
import { readCoordinatorPane } from '../workers/panes.js';
import { listWorkerRecords, type WorkerRecord } from '../workers/registry.js';
import { paneOf } from '../workers/status.js';
import { stopCaseOf } from '../workers/stop.js';

/**
 * The list of what `shutdown` ends: one row for the coordinator and one for each worker with a pane. It only reads: it sends no
 * signal, takes no lock and writes no file of the factory. A read that fails gives a value that is not known, never "none" or 0,
 * and it never stops the list.
 */

/** The Git facts of one work copy. A null is not known. A branch with a null name is a HEAD that names no branch. */
interface CopyFacts {
  readonly branch: { readonly name: string | null } | null;
  readonly changed: number | null;
  readonly unpushed: number | null;
}

/** The case of a session, or that its program has ended. Null is not known. */
type SessionCase = StopCase | 'ended' | null;

/** One row of the list. */
export interface ListedSession {
  /** The id of the worker, or the role of the coordinator. */
  readonly session: string;
  readonly pane: string | null;
  readonly state: SessionCase;
  /** Null for a session with no work copy: the coordinator, and a worker in a folder of the user. */
  readonly copy: CopyFacts | null;
  /** True when the input box holds a draft. Null is not known. The text of the draft is not kept. */
  readonly draft: boolean | null;
  readonly ends: BackgroundCounts;
}

export interface EndListRequest {
  /** The factory folder: an absolute path. */
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  readonly panes: readonly PaneRow[];
  /** The time for all Git reads together. Default: `endListWords.gitLimitMs`. */
  readonly gitLimitMs?: number;
}

const UNKNOWN_COPY: CopyFacts = { branch: null, changed: null, unpushed: null };

/**
 * The deps of the Git reads of one list. All of them share one time limit. Each program runs in a process group of its own, so the
 * stop at the limit also stops the programs that Git started, and a read that starts after the limit starts no program.
 */
const withinLimit = (deps: Deps, limitMs: number): Deps => {
  const signal = AbortSignal.timeout(limitMs);
  return { ...deps, run: (command, args, options) => deps.run(command, args, { ...options, processGroup: true, signal }) };
};

const readCopy = async (deps: Deps, workCopy: string): Promise<CopyFacts> => {
  // In a folder that is not the top of a work tree, Git would read the repo of a folder above it.
  if (!(await isWorkTreeRoot(deps, workCopy, COPY_READ))) return UNKNOWN_COPY;
  const branch = await headBranchOf(deps, workCopy, COPY_READ);
  const status = await statusOf(deps, workCopy, COPY_READ);
  const unpushed = await unpushedCountOf(deps, workCopy, COPY_READ);
  return {
    branch: branch.ok ? { name: branch.value } : null,
    changed: status.ok ? status.value.length : null,
    unpushed: unpushed.ok ? unpushed.value : null,
  };
};

/** A worker with no valid record has facts that are not known, and a worker in a folder of the user has no work copy. */
const copyOf = async (deps: Deps, record: WorkerRecord | undefined): Promise<CopyFacts | null> => {
  if (record === undefined) return UNKNOWN_COPY;
  return record.folder === undefined ? readCopy(deps, record.workCopy) : null;
};

/** The Git facts of each worker, a few work copies at one time. */
const readCopies = async (deps: Deps, request: EndListRequest, ids: readonly string[]): Promise<ReadonlyMap<string, CopyFacts | null>> => {
  const listed = await listWorkerRecords(deps, request.home);
  const records = new Map((listed.ok ? listed.value.workers : []).map((record) => [record.id, record]));
  const bounded = withinLimit(deps, request.gitLimitMs ?? endListWords.gitLimitMs);
  const copies = new Map<string, CopyFacts | null>();
  for (let at = 0; at < ids.length; at += endListWords.copiesAtOnce) {
    await Promise.all(
      ids.slice(at, at + endListWords.copiesAtOnce).map(async (id) => copies.set(id, await copyOf(bounded, records.get(id)))),
    );
  }
  return copies;
};

/** The counts of the newest session of the owner. With no pointer that can be used, no kind is known. */
const readEnds = async (deps: Deps, home: string, owner: string, workerId: string | null): Promise<BackgroundCounts> => {
  const pointer = await readSessionPointer(deps, home, workerId);
  // An empty id is the id of no session, so it gives counts that are not known.
  const sessionId = pointer.ok && pointer.value.state === 'found' ? pointer.value.sessionId : '';
  return (await readBackground(deps, home, owner, sessionId)).counts;
};

/** An ended program has no input box. */
const draftOf = async (deps: Deps, { paneId, dead }: { readonly paneId: string; readonly dead: boolean }): Promise<boolean | null> => {
  if (dead) return false;
  const look = await lookForDraft(deps, paneId);
  return look.known ? look.text !== null : null;
};

const workerState = async (deps: Deps, home: string, id: string, ended: boolean): Promise<SessionCase> => {
  if (ended) return 'ended';
  const seen = await readOwnLastSeen(deps, home, id);
  return seen.ok ? stopCaseOf(seen.value) : null;
};

const workerRow = async (
  deps: Deps, request: EndListRequest, id: string, copy: CopyFacts | null,
): Promise<ListedSession> => {
  const { row } = paneOf(request.panes, id);
  return {
    session: id,
    pane: row?.paneId ?? null,
    state: await workerState(deps, request.home, id, row?.dead === true),
    copy,
    draft: row === null ? null : await draftOf(deps, row),
    ends: await readEnds(deps, request.home, id, id),
  };
};

const coordinatorState = async (deps: Deps, home: string, ended: boolean): Promise<SessionCase> => {
  if (ended) return 'ended';
  const seen = await readOwnCoordinatorSession(deps, home);
  return seen.ok ? stopCaseOf(seen.value) : null;
};

/** The row of the coordinator, or none when the session has no coordinator pane. A pane that can not be read gives a row too. */
const coordinatorRows = async (deps: Deps, request: EndListRequest): Promise<readonly ListedSession[]> => {
  const { home, session } = request;
  const read = await readCoordinatorPane(deps, session);
  if (read.ok && read.value === null) return [];
  const pane = read.ok ? read.value : null;
  return [{
    session: roles.coordinator,
    pane: pane?.paneId ?? null,
    state: pane === null ? null : await coordinatorState(deps, home, pane.dead),
    copy: null,
    draft: pane === null ? null : await draftOf(deps, pane),
    ends: await readEnds(deps, home, session, null),
  }];
};

/** The rows of the list: the coordinator first, then the workers in order of their ids. */
export const readEndList = async (deps: Deps, request: EndListRequest): Promise<readonly ListedSession[]> => {
  const ids = workersWithPanes(request.panes);
  const copies = await readCopies(deps, request, ids);
  const rows = [...(await coordinatorRows(deps, request))];
  for (const id of ids) {
    const copy = copies.get(id);
    rows.push(await workerRow(deps, request, id, copy === undefined ? UNKNOWN_COPY : copy));
  }
  return rows;
};

const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** A dash says that each kind is known and is 0. When only some kinds are known, the text says that the rest is not. */
const endsText = (ends: BackgroundCounts): string => {
  const kinds: readonly BackgroundKind[] = Object.values(backgroundCounts.kinds);
  const known = kinds.flatMap((kind) => {
    const count = ends[kind];
    return count === null ? [] : [{ count, words: endListWords.kinds[kind] }];
  });
  if (known.length === 0) return endListWords.notKnown;
  const some = known.filter(({ count }) => count > 0);
  const whole = known.length === kinds.length;
  if (whole && some.length === 0) return endListWords.none;
  const named = (some.length === 0 ? known : some).map(({ count, words: [one, many] }) => counted(count, one, many)).join(', ');
  return whole ? named : `${named}, ${endListWords.restNotKnown}`;
};

const draftText = ({ draft, pane }: ListedSession): string => {
  if (draft === null) return endListWords.notKnown;
  return draft ? `in ${pane}` : endListWords.none;
};

const copyCells = (copy: CopyFacts | null): readonly string[] => {
  if (copy === null) return [endListWords.none, endListWords.none, endListWords.none];
  const { branch, changed, unpushed } = copy;
  return [
    branch === null ? endListWords.notKnown : visibleLine(branch.name ?? endListWords.noBranch),
    changed === null ? endListWords.notKnown : counted(changed, 'file', 'files'),
    unpushed === null ? endListWords.notKnown : counted(unpushed, 'commit', 'commits'),
  ];
};

const cellsOf = (row: ListedSession): readonly string[] => [
  row.session,
  row.state === null ? endListWords.notKnown : endListWords.states[row.state],
  ...copyCells(row.copy),
  draftText(row),
  endsText(row.ends),
];

/** The list as a person reads it. */
export const endListLines = (session: string, rows: readonly ListedSession[]): readonly OutLine[] => [
  { level: 'text', text: `This ends the session ${session}:` },
  ...tableLines(Object.values(endListWords.columns), rows.map(cellsOf)),
  { level: 'text', text: endListWords.temporaryFolders },
];

/** The rows for a JSON document. A null is a fact that is not known, and a state that is not known is `unknown`. */
export const listedJson = (rows: readonly ListedSession[]) =>
  rows.map(({ session, pane, state, copy, draft, ends }) => ({
    session,
    pane,
    state: state ?? 'unknown',
    ...(copy === null ? {} : { branch: copy.branch, changedFiles: copy.changed, unpushedCommits: copy.unpushed }),
    draft,
    background: ends,
  }));
