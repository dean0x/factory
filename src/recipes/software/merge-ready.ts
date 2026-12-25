import { z } from 'zod';
import type { BoardItem } from '../../board/contract.js';
import type { CliError, CliResult } from '../../cli/errors.js';
import type { Deps } from '../../core/deps.js';
import { parseGithubRepo } from '../../core/git.js';
import { ok } from '../../core/result.js';
import type { RecipeProject, WorkHost } from '../entry.js';
import { softwareRequestPoints } from './request-points.js';
import { checkSchema, countsOf, totalOf, type Counts } from './check-runs.js';
import { compareBaseSchema, mergeCheck, runCompare, runPrView } from './github-pr.js';
import { checkCount, checkReasons, checkRollupLimit, checkRollupReason, prWatchLabels, readinessKinds } from './words.js';

const MAX_VIEW_CHARS = 262_144;
const MERGE_POINT = softwareRequestPoints[0].id;
const prState = z.enum(['OPEN', 'CLOSED', 'MERGED']);

/** Read only the fields the merge work uses. Check details not used by the classifier are stripped. */
export const readinessPrSchema = z.strictObject({
  state: prState,
  isDraft: z.boolean(),
  headRefOid: z.string().regex(mergeCheck.shaPattern),
  headRefName: z.string().min(1).max(255),
  baseRefName: z.string(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  mergeStateStatus: z.enum(['CLEAN', 'HAS_HOOKS', 'DIRTY', 'BLOCKED', 'BEHIND', 'UNSTABLE', 'DRAFT', 'UNKNOWN']),
  reviewDecision: z.enum(['', 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']),
  mergedAt: z.iso.datetime().nullable(),
  mergeCommit: z.object({ oid: z.string().regex(mergeCheck.shaPattern) }).nullable(),
  statusCheckRollup: z.array(checkSchema).nullable(),
});

export type ReadinessPr = z.infer<typeof readinessPrSchema>;
export const readinessView = { fields: Object.keys(readinessPrSchema.shape).join(','), maxOutputChars: MAX_VIEW_CHARS } as const;

type NotReady = { readonly kind: typeof readinessKinds.notReady; readonly reasons: readonly string[] };
type HeadMoved = { readonly kind: typeof readinessKinds.headMoved; readonly head: string };
type Unreadable = { readonly kind: typeof readinessKinds.unreadable; readonly cause: string; readonly safety: boolean };
type WorkLookup = { readonly kind: typeof readinessKinds.lookup; readonly cause: string };

interface OnePr {
  readonly pr: ReadinessPr;
  /** `owner/name` of the repo of the project. */
  readonly repo: string;
}

interface BoundWork extends OnePr {
  readonly item: BoardItem;
  /** The project of the item, from the config. */
  readonly project: RecipeProject;
}

/** Why a read gives no work to act on. */
export type ReadinessStop = NotReady | HeadMoved | Unreadable | WorkLookup;

export type Readiness = ({ readonly kind: typeof readinessKinds.ready } & BoundWork) | ReadinessStop;

/** What GitHub shows before a merge: `state` is one or two lines. `clean` is false when a line names a problem. */
interface MergeState {
  readonly state: readonly string[];
  readonly clean: boolean;
}

/** The work of a merge. */
export interface MergeWork extends BoundWork, MergeState {
  readonly kind: 'work';
  /** True for a PR that is merged already: only its record can be missing. */
  readonly merged: boolean;
}

export interface ReadinessTarget {
  readonly pr: number;
  readonly head?: string | undefined;
  readonly project: RecipeProject;
}

type ReadinessHost = Pick<WorkHost, 'find' | 'facts'>;

const notReady = (...reasons: readonly string[]): NotReady => ({ kind: readinessKinds.notReady, reasons });
const unreadable = (cause: string, safety = false): Unreadable => ({ kind: readinessKinds.unreadable, cause, safety });
const readFault = ({ kind }: CliError, cause: string): Unreadable => unreadable(cause, kind === 'safety');

const stateReasonOf = (state: z.infer<typeof prState>): string | null => {
  switch (state) {
    case 'OPEN': return null;
    case 'CLOSED': return checkReasons.closed;
    case 'MERGED': return checkReasons.merged;
    default: return state satisfies never;
  }
};

const reviewReasonOf = (review: ReadinessPr['reviewDecision']): string | null => {
  switch (review) {
    case '':
    case 'APPROVED': return null;
    case 'CHANGES_REQUESTED': return checkReasons.changesRequested;
    case 'REVIEW_REQUIRED': return checkReasons.reviewRequired;
    default: return review satisfies never;
  }
};

const conflictReasonOf = (mergeable: ReadinessPr['mergeable']): string | null => {
  switch (mergeable) {
    case 'MERGEABLE': return null;
    case 'CONFLICTING': return checkReasons.conflicts;
    case 'UNKNOWN': return checkReasons.mergeableUnknown;
    default: return mergeable satisfies never;
  }
};

const mergeReasonOf = (state: ReadinessPr['mergeStateStatus']): string | null => {
  switch (state) {
    case 'CLEAN':
    case 'HAS_HOOKS': return null;
    case 'DIRTY': return checkReasons.dirty;
    case 'BLOCKED': return checkReasons.blocked;
    case 'BEHIND': return checkReasons.behindState;
    case 'UNSTABLE': return checkReasons.unstable;
    case 'DRAFT': return checkReasons.draftState;
    case 'UNKNOWN': return checkReasons.stateUnknown;
    default: return state satisfies never;
  }
};

/** GitHub can cut a long list of checks, so the counts of a full list say nothing about the rest. */
const isCutRollup = (checks: ReadinessPr['statusCheckRollup']): boolean => (checks?.length ?? 0) >= checkRollupLimit;

const checkReasonsOf = (checks: ReadinessPr['statusCheckRollup']): readonly string[] => {
  if (checks === null || checks.length === 0) return [checkReasons.noChecks];
  if (isCutRollup(checks)) return [checkRollupReason];
  const { failed, pending } = countsOf(checks);
  return [
    ...(failed > 0 ? [checkReasons.failedChecks] : []),
    ...(pending > 0 ? [checkReasons.pendingChecks] : []),
  ];
};

const present = (reasons: readonly (string | null)[]): readonly string[] => reasons.filter((reason) => reason !== null);

const openReasonsOf = (pr: ReadinessPr): readonly string[] => present([stateReasonOf(pr.state), pr.isDraft ? checkReasons.draft : null]);

const mergeStateReasonsOf = (pr: ReadinessPr): readonly string[] => present([
  reviewReasonOf(pr.reviewDecision),
  conflictReasonOf(pr.mergeable),
  mergeReasonOf(pr.mergeStateStatus),
]);

/** Each reason that the PR is not ready, without the compare result. An empty list is a ready PR. */
export const readinessReasonsOf = (pr: ReadinessPr): readonly string[] => [
  ...openReasonsOf(pr),
  ...checkReasonsOf(pr.statusCheckRollup),
  ...mergeStateReasonsOf(pr),
];

/** Read one view of the PR. A head pin that does not match gives the head that GitHub shows. Never retry. */
const readPr = async (deps: Deps, target: ReadinessTarget): Promise<({ readonly kind: 'read' } & OnePr) | HeadMoved | Unreadable> => {
  const repo = parseGithubRepo(target.project.url ?? '');
  if (repo === null) return unreadable(checkReasons.unsupportedRepo);
  const number = String(target.pr);
  if (!mergeCheck.prPattern.test(number)) return unreadable('the PR number is invalid');
  if (target.head !== undefined && !mergeCheck.shaPattern.test(target.head)) return unreadable('the head is not a full SHA');

  const view = await runPrView(deps, { repo, number, ...readinessView });
  const parsed = view.kind === 'parsed' ? readinessPrSchema.safeParse(view.value) : null;
  if (parsed?.success !== true) return unreadable(checkReasons.viewUnreadable);
  const pr = parsed.data;
  if (target.head !== undefined && target.head !== pr.headRefOid) return { kind: readinessKinds.headMoved, head: pr.headRefOid };
  return { kind: 'read', pr, repo };
};

/** The reason that the head is behind its base, or null. A base name that can not go in a compare path is a reason too. */
const behindReasonOf = async (deps: Deps, { pr, repo }: OnePr): Promise<CliResult<string | null>> => {
  const base = compareBaseSchema.safeParse(pr.baseRefName);
  if (!base.success) return ok(checkReasons.invalidBase);
  const compare = await runCompare(deps, { repo, base: base.data, head: pr.headRefOid });
  if (!compare.ok) return compare;
  return ok(compare.value > 0 ? checkReasons.behindBase : null);
};

/** Find the item of the PR. An item that records another head can not record this one, so it stops the work before a merge. */
const bindWork = async (work: ReadinessHost, target: ReadinessTarget, { pr, repo }: OnePr): Promise<({ readonly kind: 'bound' } & BoundWork) | ReadinessStop> => {
  const ref = String(target.pr);
  const found = await work.find({ point: MERGE_POINT, ref, branch: pr.headRefName, recordedHead: pr.headRefOid });
  if (!found.ok) return readFault(found.error, checkReasons.boardUnreadable);
  const lookup = found.value;
  switch (lookup.kind) {
    case readinessKinds.lookup: return lookup;
    case 'found': {
      const { item } = lookup;
      const facts = await work.facts({ item: item.id, ref, head: pr.headRefOid, project: target.project.id });
      if (!facts.ok) return readFault(facts.error, checkReasons.boardUnreadable);
      const { project, headConflict } = facts.value;
      const itemRepo = parseGithubRepo(project.url ?? '');
      if (project.id !== target.project.id || itemRepo?.toLowerCase() !== repo.toLowerCase()) return unreadable(checkReasons.otherProject);
      if (headConflict !== null) return notReady(headConflict);
      return { kind: 'bound', pr, repo, item, project };
    }
    default: return lookup satisfies never;
  }
};

/** Read one view and compare its head with the base. Read the board only for a PR that is ready. */
export const readinessFor = async (deps: Deps, work: ReadinessHost, target: ReadinessTarget): Promise<Readiness> => {
  const read = await readPr(deps, target);
  if (read.kind !== 'read') return read;
  const behind = await behindReasonOf(deps, read);
  if (!behind.ok) return readFault(behind.error, checkReasons.compareUnreadable);
  const reasons = [...readinessReasonsOf(read.pr), ...present([behind.value])];
  if (reasons.length > 0) return notReady(...reasons);
  const bound = await bindWork(work, target, read);
  return bound.kind === 'bound' ? { ...bound, kind: readinessKinds.ready } : bound;
};

const checksText = (counts: Counts): string => {
  if (totalOf(counts) === 0) return checkReasons.noChecks;
  const { passed, failed, pending } = prWatchLabels;
  const parts = [
    ...(counts.failed > 0 ? [checkCount(counts.failed, failed)] : []),
    ...(counts.pending > 0 ? [checkCount(counts.pending, pending)] : []),
  ];
  return parts.length === 0 ? checkCount(counts.passed, passed) : parts.join(', ');
};

/** Say in one line which head and checks GitHub shows, and in a second line what else is not ready. */
const mergeStateOf = (pr: ReadinessPr, number: number, behind: string | null): MergeState => {
  const counts = countsOf(pr.statusCheckRollup ?? []);
  const others = [
    ...openReasonsOf(pr),
    ...(isCutRollup(pr.statusCheckRollup) ? [checkRollupReason] : []),
    ...mergeStateReasonsOf(pr),
    ...present([behind]),
  ];
  return {
    state: [`PR ${number} at ${pr.headRefOid}: ${checksText(counts)}.`, ...(others.length === 0 ? [] : [`State: ${others.join('; ')}.`])],
    clean: others.length === 0 && counts.failed === 0 && counts.pending === 0 && counts.passed > 0,
  };
};

/** Read the PR, its state and its item. No state of the PR stops the work: GitHub decides if the PR can merge. */
export const mergeWorkFor = async (deps: Deps, work: ReadinessHost, target: ReadinessTarget): Promise<MergeWork | ReadinessStop> => {
  const read = await readPr(deps, target);
  if (read.kind !== 'read') return read;
  const { pr } = read;
  if (pr.state === mergeCheck.mergedState) {
    if (pr.mergedAt === null) return unreadable(checkReasons.noMergeTime);
    const bound = await bindWork(work, target, read);
    return bound.kind === 'bound' ? { ...bound, kind: 'work', merged: true, state: [], clean: true } : bound;
  }
  const behind = await behindReasonOf(deps, read);
  const bound = await bindWork(work, target, read);
  if (bound.kind !== 'bound') return bound;
  return { ...bound, kind: 'work', merged: false, ...mergeStateOf(pr, target.pr, behind.ok ? behind.value : checkReasons.compareUnreadable) };
};
