import { z } from 'zod';
import { displayLine } from '../../cli/output.js';
import type { Deps } from '../../core/deps.js';
import { parseGithubRepo } from '../../core/git.js';
import type { RecipeProject, WorkHost } from '../entry.js';
import { softwareRequestPoints } from './request-points.js';
import { checkSchema, countsOf, totalOf, type Counts } from './check-runs.js';
import { mergeCheck, runPrView } from './github-pr.js';
import { checkCount, checkListTooLong, checkReasons, checkRollupLimit, checkRollupReason, prMergeLimits, prWatchLabels, readinessKinds, type mergeMethods } from './words.js';

const MAX_VIEW_CHARS = 262_144;
const MERGE_POINT = softwareRequestPoints[0].id;
const prState = z.enum(['OPEN', 'CLOSED', 'MERGED']);

/** Read only the fields the merge work uses. Check details not used by the classifier are stripped. */
export const readinessPrSchema = z.strictObject({
  state: prState,
  isDraft: z.boolean(),
  headRefOid: z.string().regex(mergeCheck.shaPattern),
  headRefName: z.string().min(1).max(255),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  mergeStateStatus: z.enum(['CLEAN', 'HAS_HOOKS', 'DIRTY', 'BLOCKED', 'BEHIND', 'UNSTABLE', 'DRAFT', 'UNKNOWN']),
  reviewDecision: z.enum(['', 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']),
  mergedAt: z.iso.datetime().nullable(),
  statusCheckRollup: z.array(checkSchema).nullable(),
});

export type ReadinessPr = z.infer<typeof readinessPrSchema>;
export const readinessView = { fields: Object.keys(readinessPrSchema.shape).join(','), maxOutputChars: MAX_VIEW_CHARS } as const;

type NotReady = { readonly kind: typeof readinessKinds.notReady; readonly reasons: readonly string[] };
type HeadMoved = { readonly kind: typeof readinessKinds.headMoved; readonly head: string };
type Unreadable = { readonly kind: typeof readinessKinds.unreadable; readonly cause: string };

interface OnePr {
  readonly pr: ReadinessPr;
  /** `owner/name` of the repo of the project. */
  readonly repo: string;
}

/** The id of the item that a merge records, or the reason that no item changes. */
export type MergeItem =
  | { readonly kind: 'found'; readonly id: string }
  | { readonly kind: 'none'; readonly reason: string };

interface BoundWork extends OnePr {
  readonly item: MergeItem;
}

/** Why a read gives no work to act on. */
export type ReadinessStop = NotReady | HeadMoved | Unreadable;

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

interface PrPin {
  readonly pr: number;
  readonly head?: string | undefined;
}

export interface ReadinessTarget extends PrPin {
  readonly project: RecipeProject;
}

type ReadinessHost = Pick<WorkHost, 'find' | 'facts'>;

export type MergeDestination = {
  readonly repo: string;
  readonly method: (typeof mergeMethods)[number] | undefined;
} & (
  | { readonly project: { readonly id: string; readonly work: WorkHost } }
  | { readonly project?: undefined; readonly noItem: string }
);

const notReady = (...reasons: readonly string[]): NotReady => ({ kind: readinessKinds.notReady, reasons });
const unreadable = (cause: string): Unreadable => ({ kind: readinessKinds.unreadable, cause });
const noItem = (reason: string): MergeItem => ({ kind: 'none', reason: displayLine(reason, prMergeLimits.maxErrorChars) });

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
export const isCutRollup = (checks: ReadinessPr['statusCheckRollup']): boolean => (checks?.length ?? 0) >= checkRollupLimit;

export const checkReasonsOf = (checks: ReadinessPr['statusCheckRollup']): readonly string[] => {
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

/** Each reason that the PR is not ready. An empty list is a ready PR. */
export const readinessReasonsOf = (pr: ReadinessPr): readonly string[] => [
  ...openReasonsOf(pr),
  ...checkReasonsOf(pr.statusCheckRollup),
  ...mergeStateReasonsOf(pr),
];

/** Read one view of the PR. A head pin that does not match gives the head that GitHub shows. Never retry. */
const readPr = async (deps: Deps, repo: string, target: PrPin, cutReason?: string): Promise<({ readonly kind: 'read' } & OnePr) | HeadMoved | Unreadable> => {
  const number = String(target.pr);
  if (!mergeCheck.prPattern.test(number)) return unreadable('the PR number is invalid');
  if (target.head !== undefined && !mergeCheck.shaPattern.test(target.head)) return unreadable('the head is not a full SHA');

  const view = await runPrView(deps, { repo, number, ...readinessView });
  if (view.kind === 'too-long' && cutReason !== undefined) return unreadable(cutReason);
  const parsed = view.kind === 'parsed' ? readinessPrSchema.safeParse(view.value) : null;
  if (parsed?.success !== true) return unreadable(checkReasons.viewUnreadable);
  const pr = parsed.data;
  if (target.head !== undefined && target.head !== pr.headRefOid) return { kind: readinessKinds.headMoved, head: pr.headRefOid };
  return { kind: 'read', pr, repo };
};

/** Find the item of the PR. A board that gives no item for the record never stops the merge: the value holds the reason. */
const itemOf = async (work: ReadinessHost, projectId: string, number: number, pr: ReadinessPr): Promise<MergeItem> => {
  const ref = String(number);
  const found = await work.find({ point: MERGE_POINT, ref, branch: pr.headRefName, recordedHead: pr.headRefOid });
  if (!found.ok) return noItem(found.error.message);
  if (found.value.kind === 'lookup') return noItem(found.value.cause);
  const { id } = found.value.item;
  const facts = await work.facts({ item: id, ref, head: pr.headRefOid, project: projectId });
  if (!facts.ok) return noItem(facts.error.message);
  const { project, headConflict } = facts.value;
  if (project.id !== projectId) return noItem(checkReasons.otherProject);
  return headConflict === null ? { kind: 'found', id } : noItem(headConflict);
};

/** Read one view of the PR. Read the board only for a PR that is ready. */
export const readinessFor = async (deps: Deps, work: ReadinessHost, target: ReadinessTarget): Promise<Readiness> => {
  const repo = parseGithubRepo(target.project.url ?? '');
  if (repo === null) return unreadable(checkReasons.unsupportedRepo);
  const read = await readPr(deps, repo, target);
  if (read.kind !== 'read') return read;
  const { pr } = read;
  const reasons = readinessReasonsOf(pr);
  if (reasons.length > 0) return notReady(...reasons);
  return { kind: readinessKinds.ready, pr, repo, item: await itemOf(work, target.project.id, target.pr, pr) };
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
const mergeStateOf = (pr: ReadinessPr, number: number): MergeState => {
  const counts = countsOf(pr.statusCheckRollup ?? []);
  const others = [
    ...openReasonsOf(pr),
    ...(isCutRollup(pr.statusCheckRollup) ? [checkRollupReason] : []),
    ...mergeStateReasonsOf(pr),
  ];
  return {
    state: [`PR ${number} at ${pr.headRefOid}: ${checksText(counts)}.`, ...(others.length === 0 ? [] : [`State: ${others.join('; ')}.`])],
    clean: others.length === 0 && counts.failed === 0 && counts.pending === 0 && counts.passed > 0,
  };
};

/** Read the PR, its state and its item. No state of the PR stops the work: GitHub decides if the PR can merge. */
export const mergeWorkFor = async (deps: Deps, target: MergeDestination & PrPin, waited = false): Promise<MergeWork | ReadinessStop> => {
  const read = await readPr(deps, target.repo, target, waited ? checkListTooLong : undefined);
  if (read.kind !== 'read') return read;
  const { pr, repo } = read;
  const merged = pr.state === mergeCheck.mergedState;
  if (merged && pr.mergedAt === null) return unreadable(checkReasons.noMergeTime);
  const state = merged ? { state: [], clean: true } : mergeStateOf(pr, target.pr);
  const { project } = target;
  const item = project === undefined ? noItem(target.noItem) : await itemOf(project.work, project.id, target.pr, pr);
  return { kind: 'work', pr, repo, item, merged, ...state };
};
