import { err, ok, type Result } from '../core/result.js';
import { mergeLimits, roles } from '../names.js';

export interface DiffLine {
  readonly kind: 'equal' | 'remove' | 'insert';
  readonly line: string;
}

type CapFault = { readonly kind: 'over-cap'; readonly cap: 'bytes' | 'lines' | 'line-width' };
export type MergeFault = CapFault | { readonly kind: 'over-work'; readonly fullDiff: readonly DiffLine[] };

export interface ConflictHunk {
  /** The half-open range of lines in the base. */
  readonly start: number;
  readonly end: number;
  readonly base: readonly string[];
  readonly owner: readonly string[];
  readonly incoming: readonly string[];
}

export type TextMerge =
  | { readonly kind: 'clean'; readonly text: string }
  | { readonly kind: 'conflict'; readonly hunks: readonly ConflictHunk[]; readonly ownerText: string };

const linesOf = (text: string): Result<readonly string[], CapFault> => {
  if (Buffer.byteLength(text, 'utf8') > mergeLimits.maxBytes) return err({ kind: 'over-cap', cap: 'bytes' });
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length > mergeLimits.maxLines) return err({ kind: 'over-cap', cap: 'lines' });
  if (lines.some((line) => Buffer.byteLength(line, 'utf8') > mergeLimits.maxLineBytes)) {
    return err({ kind: 'over-cap', cap: 'line-width' });
  }
  return ok(lines);
};

const overWork = (before: readonly string[], after: readonly string[]): MergeFault => ({
  kind: 'over-work',
  fullDiff: [
    ...before.map((line): DiffLine => ({ kind: 'remove', line })),
    ...after.map((line): DiffLine => ({ kind: 'insert', line })),
  ],
});

const DIAGONAL_ZERO = mergeLimits.maxEdits + 1;
const frontierOf = (): Int32Array => new Int32Array(2 * DIAGONAL_ZERO + 1).fill(-1);
const at = (frontier: Int32Array, diagonal: number): number => frontier[DIAGONAL_ZERO + diagonal] ?? -1;
const fromDiagonal = (frontier: Int32Array, diagonal: number, edits: number): number =>
  diagonal === -edits || (diagonal !== edits && at(frontier, diagonal - 1) < at(frontier, diagonal + 1))
    ? diagonal + 1
    : diagonal - 1;

/** Follow the bounded search trace back to the start. Each hop undoes a run of matches and one edit. */
const backtrack = (
  before: readonly string[],
  after: readonly string[],
  trace: readonly Int32Array[],
): readonly DiffLine[] | null => {
  let x = before.length;
  let y = after.length;
  const reversed: DiffLine[] = [];
  for (let edits = trace.length - 1; edits >= 0; edits -= 1) {
    const row = trace[edits];
    if (row === undefined) return null;
    const priorDiagonal = fromDiagonal(row, x - y, edits);
    const priorX = edits === 0 ? 0 : at(row, priorDiagonal);
    const priorY = edits === 0 ? 0 : priorX - priorDiagonal;
    for (; x > priorX && y > priorY; x -= 1, y -= 1) {
      const line = before[x - 1];
      if (line === undefined) return null;
      reversed.push({ kind: 'equal', line });
    }
    if (edits === 0) break;
    const remove = x > priorX;
    const line = remove ? before[x - 1] : after[y - 1];
    if (line === undefined) return null;
    reversed.push({ kind: remove ? 'remove' : 'insert', line });
    x = priorX;
    y = priorY;
  }
  return reversed.reverse();
};

/** Myers search: for each edit count, keep only the farthest position on each diagonal. */
const myers = (before: readonly string[], after: readonly string[]): readonly DiffLine[] | null => {
  if (Math.abs(before.length - after.length) > mergeLimits.maxEdits) return null;
  let previous = frontierOf();
  previous[DIAGONAL_ZERO + 1] = 0;
  const trace: Int32Array[] = [];
  for (let edits = 0; edits <= mergeLimits.maxEdits; edits += 1) {
    trace.push(previous);
    const frontier = frontierOf();
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const prior = fromDiagonal(previous, diagonal, edits);
      let x = at(previous, prior) + (prior < diagonal ? 1 : 0);
      let y = x - diagonal;
      for (; x < before.length && y < after.length && before[x] === after[y]; x += 1, y += 1) {
        // Advance past matching lines.
      }
      if (x === before.length && y === after.length) return backtrack(before, after, trace);
      frontier[DIAGONAL_ZERO + diagonal] = x;
    }
    previous = frontier;
  }
  return null;
};

/** The ordered line diff. The edit limit counts insertions and removals. */
export const diffText = (before: string, after: string): Result<readonly DiffLine[], MergeFault> => {
  const left = linesOf(before);
  if (!left.ok) return left;
  const right = linesOf(after);
  if (!right.ok) return right;
  const diff = myers(left.value, right.value);
  return diff === null ? err(overWork(left.value, right.value)) : ok(diff);
};

type Side = typeof roles.owner | 'incoming';
interface Change {
  readonly side: Side;
  readonly start: number;
  end: number;
  readonly lines: string[];
}

/** Each run of edits between matches replaces a half-open base range. */
const changesOf = (diff: readonly DiffLine[], side: Side): Change[] => {
  const changes: Change[] = [];
  let atBase = 0;
  let open: Change | undefined;
  for (const entry of diff) {
    if (entry.kind === 'equal') {
      open = undefined;
      atBase += 1;
      continue;
    }
    if (open === undefined) {
      open = { side, start: atBase, end: atBase, lines: [] };
      changes.push(open);
    }
    if (entry.kind === 'insert') open.lines.push(entry.line);
    else {
      atBase += 1;
      open.end = atBase;
    }
  }
  return changes;
};

/** Both lists already follow the order of the base. */
const orderedChanges = (owner: readonly Change[], incoming: readonly Change[]): readonly Change[] => {
  const ordered: Change[] = [];
  let index = 0;
  for (const change of owner) {
    for (; index < incoming.length; index += 1) {
      const next = incoming[index];
      if (next === undefined || next.start > change.start) break;
      ordered.push(next);
    }
    ordered.push(change);
  }
  return ordered.concat(incoming.slice(index));
};

/** Null marks a line that this side adds at more than one place. */
const additionsOf = (changes: readonly Change[]): ReadonlyMap<string, number | null> => {
  const additions = new Map<string, number | null>();
  for (const { start, lines } of changes) {
    for (const line of lines) {
      if (line.trim() === '') continue;
      const prior = additions.get(line);
      additions.set(line, prior === undefined || prior === start ? start : null);
    }
  }
  return additions;
};

const addsElsewhere = (changes: readonly Change[], other: ReadonlyMap<string, number | null>): boolean =>
  changes.some(({ start, lines }) => lines.some((line) => {
    const at = other.get(line);
    return at !== undefined && at !== start;
  }));

const project = (base: readonly string[], start: number, end: number, changes: readonly Change[]): readonly string[] => {
  let cursor = start;
  const lines: string[] = [];
  for (const change of changes) {
    lines.push(...base.slice(cursor, change.start), ...change.lines);
    cursor = change.end;
  }
  lines.push(...base.slice(cursor, end));
  return lines;
};

const sameLines = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((line, index) => line === right[index]);

const isSameChange = (left: Change, right: Change): boolean =>
  left.start === right.start && left.end === right.end && sameLines(left.lines, right.lines);

/** The changes that the other side does not make at the same place. */
const ownChanges = (changes: readonly Change[], other: readonly Change[]): readonly Change[] => {
  const byStart = new Map(other.map((change) => [change.start, change]));
  return changes.filter((change) => {
    const match = byStart.get(change.start);
    return match === undefined || !isSameChange(change, match);
  });
};

const combine = (base: readonly string[], ownerEdits: readonly Change[], incomingEdits: readonly Change[]): TextMerge => {
  const edits = orderedChanges(ownerEdits, incomingEdits);
  const ownerAdditions = additionsOf(ownChanges(ownerEdits, incomingEdits));
  const incomingAdditions = additionsOf(ownChanges(incomingEdits, ownerEdits));
  const lines: string[] = [];
  const hunks: ConflictHunk[] = [];
  let cursor = 0;
  for (let i = 0; i < edits.length; i += 1) {
    const first = edits[i];
    if (first === undefined) break;
    const { start } = first;
    let { end } = first;
    const group: Record<Side, Change[]> = { owner: [], incoming: [] };
    group[first.side].push(first);
    for (let j = i + 1; j < edits.length; j += 1) {
      const next = edits[j];
      if (next === undefined || next.start > end) break;
      end = Math.max(end, next.end);
      group[next.side].push(next);
      i = j;
    }
    const owner = project(base, start, end, group.owner);
    const incoming = project(base, start, end, group.incoming);
    lines.push(...base.slice(cursor, start));
    const [left] = group.owner;
    const [right] = group.incoming;
    const touches = left !== undefined && right !== undefined;
    const sameChange = touches && group.owner.length === 1 && group.incoming.length === 1 && isSameChange(left, right);
    if (!sameChange && (touches || addsElsewhere(group.owner, incomingAdditions) || addsElsewhere(group.incoming, ownerAdditions))) {
      hunks.push({ start, end, base: base.slice(start, end), owner, incoming });
      lines.push(...owner);
    } else {
      lines.push(...(left === undefined ? incoming : owner));
    }
    cursor = end;
  }
  lines.push(...base.slice(cursor));
  const text = lines.join('\n');
  if (hunks.length > 0) return { kind: 'conflict', hunks, ownerText: text };
  return { kind: 'clean', text };
};

/** Merge LF bodies. An over-work fault gives a complete owner-to-package diff with no search. */
export const mergeText = (base: string, owner: string, incoming: string): Result<TextMerge, MergeFault> => {
  const baseLines = linesOf(base);
  if (!baseLines.ok) return baseLines;
  const ownerLines = linesOf(owner);
  if (!ownerLines.ok) return ownerLines;
  const incomingLines = linesOf(incoming);
  if (!incomingLines.ok) return incomingLines;
  const ownerDiff = myers(baseLines.value, ownerLines.value);
  if (ownerDiff === null) return err(overWork(ownerLines.value, incomingLines.value));
  const incomingDiff = myers(baseLines.value, incomingLines.value);
  if (incomingDiff === null) return err(overWork(ownerLines.value, incomingLines.value));
  return ok(combine(baseLines.value, changesOf(ownerDiff, roles.owner), changesOf(incomingDiff, 'incoming')));
};
