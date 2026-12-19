import { workerRecord } from '../names.js';
import { keyOf, type HomeTag } from '../workers/usage-key.js';
import type { UsageEstimate, UsageEstimates } from '../workers/usage.js';

export interface TokenWorker {
  readonly id: string;
  readonly itemId: string | null;
}

export interface TokenJoinInput {
  readonly workers: readonly TokenWorker[];
  readonly estimates: UsageEstimates | null;
  readonly homeTag: HomeTag | null;
  readonly fresh: boolean;
}

type TokenRange = Extract<UsageEstimate, { readonly basis: 'similar' | 'wide' }> & {
  readonly subscription: 'claude' | 'codex';
};

export type TokenCell =
  | { readonly state: 'none' | 'unknown'; readonly estimate: null }
  | { readonly state: 'range'; readonly estimate: TokenRange };

export interface TokenJoin {
  readonly cells: ReadonlyMap<string, TokenCell>;
  readonly notes: readonly string[];
}

const noCell: TokenCell = { state: 'none', estimate: null };
const unknownCell: TokenCell = { state: 'unknown', estimate: null };

const cellOf = (estimates: UsageEstimates | null, key: string): TokenCell => {
  if (estimates === null) return unknownCell;
  const entry = estimates.byKey.get(key);
  if (entry === undefined) return noCell;
  if (entry.status !== 'valid') return unknownCell;
  const { estimate } = entry;
  const { subscription } = estimate;
  if (estimate.basis === 'none' || (subscription !== 'claude' && subscription !== 'codex')) return noCell;
  return { state: 'range', estimate: { ...estimate, subscription } };
};

/** Join only exact keys. The meter parser owns the bounded estimate map. */
export const joinTokens = ({ workers, estimates, homeTag, fresh }: TokenJoinInput): TokenJoin => {
  const cells = new Map<string, TokenCell>();
  if (workers.length > workerRecord.maxEntries) return { cells, notes: ['Too many workers for token estimates.'] };
  const available = fresh ? estimates : null;
  let invalidKey = false;
  for (const { id, itemId } of workers) {
    if (homeTag === null || itemId === null) {
      cells.set(id, noCell);
      continue;
    }
    const key = keyOf(homeTag, itemId);
    if (!key.ok) {
      invalidKey = true;
      cells.set(id, noCell);
      continue;
    }
    cells.set(id, cellOf(available, key.value));
  }
  const notes: string[] = [];
  if (homeTag === null) notes.push('No usable home tag. No token estimates match this home.');
  if (invalidKey) notes.push('An item key does not match the meter label rule.');
  return { cells, notes };
};
