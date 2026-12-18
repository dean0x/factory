import { checkFileAddress } from '../comms/address.js';
import { isOverCallCap, type ChildReportRead } from '../comms/report-read.js';
import type { NodeReport, ReportCounts, ReportRequest } from '../comms/report-schema.js';
import type { Transport } from '../comms/transport.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { comparable } from '../core/paths.js';
import { err, ok, type Result } from '../core/result.js';
import { childReasons, reportKeys, reportLimits, reportWords, treeLimits, treeReasons, treeWords } from '../names.js';

/**
 * The walk over the report files of the child nodes. It starts at the `children` of the own config and goes down through the child
 * entries that each report lists. It reads files only, through the transport and the real path of a folder: it starts no process,
 * asks no multiplexer and sets no timer, so it needs no other node to run.
 *
 * Every report is data to check. A row holds the text of a child (an id, an address, a path) in `report` only, and its `reason` is
 * fixed text of this program, so text of a child can not reach a reason.
 */

const states = reportWords.childStates;
const countKeys = reportKeys.counts;

/** The text between the node ids of an origin that a node forwarded: `a/b#1` is request 1 of node `b`, as node `a` reports it. */
const ORIGIN_NODE_SEPARATOR = '/';

/** One entry that the walk reads: the id and the `file://` address of a node, as a config or the report of its parent lists them. */
export interface TreeEntry {
  readonly id: string;
  readonly address: string;
}

export interface TreeRequest {
  /** The home of the own node: an absolute path. */
  readonly home: string;
  /** The id of the own node. */
  readonly id: string;
  /** The `children` of the own config, in order. The walk starts here. */
  readonly children: readonly TreeEntry[];
  readonly transport: Transport;
}

/** The state of a row: one of the states of a child row for a node, or `warning` for a row that tells of the walk. */
export type TreeState = (typeof states)[keyof typeof states] | typeof treeWords.warning;

/**
 * The data of a row. All text here may come from a file of a child: an output must clean it first. `source` is the path of the report
 * file, or null when no file was read. `reportedBy` is the id of the node whose report listed this entry, or null for an entry of the
 * own config.
 */
export interface TreeReport {
  readonly source: string | null;
  readonly id: string;
  readonly address: string;
  readonly layer: number | null;
  readonly counts: ReportCounts | null;
  /** The age of the report file in whole seconds. */
  readonly age: number | null;
  readonly reportedBy: string | null;
}

/**
 * One row of the walk. `depth` is the depth of the entry that the row tells of: 1 for an entry of the own config. A row that tells of
 * the walk (`warning`) has the depth of the node that it tells of, and follows the row of that node. `reason` is fixed text, or null for
 * a node that is `ok`.
 */
export interface TreeRow {
  readonly depth: number;
  readonly state: TreeState;
  readonly reason: string | null;
  readonly report: TreeReport;
}

/** The rows in order, at most `treeLimits.maxLines`, and the count of rows that the line cap left out. */
export interface TreeWalkResult<Row> {
  readonly rows: readonly Row[];
  readonly omitted: number;
}

export type TreeWalk = TreeWalkResult<TreeRow>;

export interface TreeVisit<Entry> {
  readonly entry: Entry;
  readonly depth: number;
}

type Emit<Row> = (row: Row) => void;

type TreeBlockReason = typeof childReasons.cycle | typeof childReasons.duplicateId | typeof childReasons.depthCap
  | typeof childReasons.nodeCap | typeof treeReasons.stepCap;

export type ActionTreeBlock =
  | { readonly reason: typeof treeReasons.cycle | typeof treeReasons.duplicateId; readonly exitCode: 4 }
  | { readonly reason: typeof treeReasons.depthCap | typeof treeReasons.nodeCap | typeof treeReasons.stepCap; readonly exitCode: 1 };

/** The command checks each target before it gives the walk that target's real home. */
export interface ActionTreeRequest<Entry extends { readonly id: string }, Target extends { readonly home: string }, Row> {
  readonly root: Entry;
  readonly targetOf: (node: TreeVisit<Entry>) => Promise<Result<Target, Row>>;
  /** Return children from the checked config, or null if the id was not confirmed and the walk cannot go below it. */
  readonly visit: (node: TreeVisit<Entry>, target: Target, emit: Emit<Row>) => Promise<readonly Entry[] | null>;
  readonly blockedRow: (node: TreeVisit<Entry>, block: ActionTreeBlock) => Row;
  /** Observe all rows, also those the line cap leaves out. Use this for the total verdict. */
  readonly onRow?: Emit<Row>;
}

type VisitOutcome<Entry, Row> =
  | { readonly kind: 'skip' | 'stop' }
  | { readonly kind: 'visited'; readonly children: readonly Entry[]; readonly depthCap?: () => Row };

interface Traversal<Entry extends { readonly id: string }, Target, Row> {
  readonly entries: readonly Entry[];
  readonly seenRoot?: { readonly id: string; readonly key: string };
  readonly keyOf: (node: TreeVisit<Entry>) => Promise<Result<{ readonly key: string; readonly target: Target }, Row>>;
  readonly visit: (node: TreeVisit<Entry>, target: Target, emit: Emit<Row>) => Promise<VisitOutcome<Entry, Row>>;
  readonly blockedRow: (node: TreeVisit<Entry>, reason: TreeBlockReason) => Row | undefined;
  readonly onRow?: Emit<Row>;
}

interface ReportEntry extends TreeEntry {
  readonly reportedBy: string | null;
}

type Pending = TreeVisit<ReportEntry>;

const reportOf = (pending: Pending, parts: Partial<TreeReport> = {}): TreeReport => ({
  source: null,
  id: pending.entry.id,
  address: pending.entry.address,
  layer: null,
  counts: null,
  age: null,
  reportedBy: pending.entry.reportedBy,
  ...parts,
});

const rowOf = (pending: Pending, state: TreeState, reason: string | null, parts: Partial<TreeReport> = {}): TreeRow => ({
  depth: pending.depth,
  state,
  reason,
  report: reportOf(pending, parts),
});

/** The real path of a folder. A folder that cannot be resolved keeps its own path: the read of its report then gives the answer. */
const realPathOf = async (deps: Deps, path: string): Promise<string> => {
  const real = await deps.fs.realpath(path);
  return real.ok ? real.value : path;
};

/**
 * True when the origin of a request names the node that reports it, by whole segments: `<node id>#<request id>`, with the ids of
 * deeper nodes after the node id and a slash between the ids. The node id is the first segment, every segment is a slug, and the text
 * after the first hash is the id of the request. A string prefix of the node id does not pass.
 */
const originPasses = (node: string, request: ReportRequest): boolean => {
  const at = request.origin.indexOf(reportWords.originSeparator);
  if (at < 0 || request.origin.slice(at + 1) !== request.id) return false;
  const segments = request.origin.slice(0, at).split(ORIGIN_NODE_SEPARATOR);
  return segments[0] === node && segments.every((segment) => isSlug(segment));
};

const countsOf = (report: NodeReport, requests: number): ReportCounts => ({
  [countKeys.workers]: report.workers.length,
  [countKeys.inProgress]: report.inProgress.length,
  [countKeys.requests]: requests,
  [countKeys.children]: report.children.length,
});

interface PendingList<Entry> {
  readonly entries: readonly Entry[];
  readonly depth: number;
  next: number;
}

/** Each stack frame holds a child list in its given order. The stack has at most one frame per depth. */
const takeNext = <Entry>(stack: PendingList<Entry>[]): TreeVisit<Entry> | undefined => {
  const frame = stack.at(-1);
  if (frame === undefined) return undefined;
  const entry = frame.entries[frame.next];
  frame.next += 1;
  if (frame.next === frame.entries.length) stack.pop();
  return entry === undefined ? undefined : { entry, depth: frame.depth };
};

/** Traverse depth first. Only a confirmed id reserves that id, but each resolved folder is seen once. */
const traverseTree = async <Entry extends { readonly id: string }, Target, Row>(
  source: Traversal<Entry, Target, Row>,
): Promise<TreeWalkResult<Row>> => {
  const root = source.seenRoot;
  const paths = new Set(root === undefined ? [] : [root.key]);
  const ids = new Set(root === undefined ? [] : [root.id]);
  const stack: PendingList<Entry>[] = [];
  const rows: Row[] = [];
  let omitted = 0;
  let visits = 0;
  const result = (): TreeWalkResult<Row> => ({ rows, omitted });
  const emit: Emit<Row> = (row) => {
    source.onRow?.(row);
    if (rows.length < treeLimits.maxLines) rows.push(row);
    else omitted += 1;
  };
  const emitBlock = (node: TreeVisit<Entry>, reason: TreeBlockReason): void => {
    const row = source.blockedRow(node, reason);
    if (row !== undefined) emit(row);
  };

  if (source.entries.length > 0) stack.push({ entries: source.entries, depth: root === undefined ? 0 : 1, next: 0 });
  // A checked config or report can add at most 200 children per visit.
  const maxSteps = source.entries.length + treeLimits.maxNodes * reportLimits.maxChildren;
  for (let step = 0; step < maxSteps; step += 1) {
    const node = takeNext(stack);
    if (node === undefined) return result();
    const keyed = await source.keyOf(node);
    if (!keyed.ok) {
      emit(keyed.error);
      continue;
    }
    const { key, target } = keyed.value;
    if (paths.has(key)) {
      emitBlock(node, childReasons.cycle);
      continue;
    }
    paths.add(key);
    if (ids.has(node.entry.id)) {
      emitBlock(node, childReasons.duplicateId);
      continue;
    }
    if (visits >= treeLimits.maxNodes) {
      emitBlock(node, childReasons.nodeCap);
      return result();
    }

    visits += 1;
    const outcome = await source.visit(node, target, emit);
    if (outcome.kind === 'stop') return result();
    if (outcome.kind !== 'visited') continue;
    ids.add(node.entry.id);
    if (outcome.children.length === 0) continue;
    if (node.depth >= treeLimits.maxDepth) {
      if (outcome.depthCap === undefined) emitBlock(node, childReasons.depthCap);
      else emit(outcome.depthCap());
      continue;
    }
    stack.push({ entries: outcome.children, depth: node.depth + 1, next: 0 });
  }
  const next = takeNext(stack);
  if (next !== undefined) emitBlock(next, treeReasons.stepCap);
  return result();
};

/** The action walk uses only paths from the target check. It never resolves a path or falls back to a raw path. */
export const walkActionTree = <Entry extends { readonly id: string }, Target extends { readonly home: string }, Row>(
  deps: Deps,
  request: ActionTreeRequest<Entry, Target, Row>,
): Promise<TreeWalkResult<Row>> =>
  traverseTree<Entry, Target, Row>({
    entries: [request.root],
    keyOf: async (node) => {
      const checked = await request.targetOf(node);
      return checked.ok ? ok({ key: comparable(deps, checked.value.home), target: checked.value }) : checked;
    },
    visit: async (node, target, emit) => {
      const children = await request.visit(node, target, emit);
      return children === null ? { kind: 'skip' } : { kind: 'visited', children };
    },
    blockedRow: (node, reason) => {
      if (reason === treeReasons.cycle || reason === treeReasons.duplicateId) return request.blockedRow(node, { reason, exitCode: 4 });
      return request.blockedRow(node, { reason, exitCode: 1 });
    },
    ...(request.onRow === undefined ? {} : { onRow: request.onRow }),
  });

/** The rows and children of a report whose id matches its entry. */
const takeReport = (pending: Pending, read: Extract<ChildReportRead, { state: 'read' }>, emit: Emit<TreeRow>): VisitOutcome<ReportEntry, TreeRow> => {
  const { report } = read;
  const passing = report.requests.filter((item) => originPasses(report.id, item)).length;
  emit(rowOf(pending, states.ok, null, { source: read.source, layer: report.layer, counts: countsOf(report, passing), age: read.age }));
  const dropped = report.requests.length - passing;
  if (dropped > 0) {
    emit(rowOf(pending, treeWords.warning, `${treeWords.requestsDropped}: ${dropped}`, { source: read.source }));
  }
  return {
    kind: 'visited',
    children: report.children.map(({ id, address }) => ({ id, address, reportedBy: report.id })),
    depthCap: () => rowOf(pending, treeWords.warning, childReasons.depthCap, { source: read.source }),
  };
};

/** Walk the reports under the own node. Only this walk has a byte cap and a raw path fallback. */
export const walkTree = async (deps: Deps, request: TreeRequest): Promise<TreeWalk> => {
  let bytes = 0;
  return traverseTree<ReportEntry, string, TreeRow>({
    entries: request.children.map(({ id, address }) => ({ id, address, reportedBy: null })),
    seenRoot: { id: request.id, key: await realPathOf(deps, request.home) },
    keyOf: async (node) => {
      const { address } = node.entry;
      const checked = checkFileAddress(address);
      if (!checked.ok) return err(rowOf(node, states.unknown, childReasons.addressInvalid));
      return ok({ key: await realPathOf(deps, checked.value), target: address });
    },
    visit: async (node, address, emit) => {
      const left = treeLimits.maxWalkBytes - bytes;
      if (left <= 0) {
        emit(rowOf(node, treeWords.warning, childReasons.byteCap));
        return { kind: 'stop' };
      }
      const cap = Math.min(left, reportLimits.maxBytes);
      const read = await request.transport.report(address, cap);
      bytes += read.bytes;
      const parts = { source: read.source, age: read.age };
      if (isOverCallCap(read, cap)) {
        emit(rowOf(node, treeWords.warning, childReasons.byteCap, parts));
        return { kind: 'stop' };
      }
      if (read.state === 'unknown') {
        emit(rowOf(node, states.unknown, read.reason, parts));
        return { kind: 'skip' };
      }
      if (read.report.id !== node.entry.id) {
        emit(rowOf(node, states.mismatch, childReasons.otherId, parts));
        return { kind: 'skip' };
      }
      return takeReport(node, read, emit);
    },
    blockedRow: (node, reason) => reason === treeReasons.stepCap ? undefined : rowOf(node, treeWords.warning, reason),
  });
};
