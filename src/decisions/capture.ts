import { createHash } from 'node:crypto';
import { err, type Result } from '../core/result.js';
import { decisionPages } from '../names.js';
import { renderDecisionPage, type CapturedDecision, type DecisionPage } from './page.js';

const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX_TIME = 0xffffffffffff;

const encode = (value: bigint, width: number): string => {
  let digits = '';
  for (let i = width - 1; i >= 0; i -= 1) digits += BASE32.charAt(Number((value >> BigInt(i * 5)) & 31n));
  return digits;
};

const { keys } = decisionPages;
type Core = Pick<DecisionPage, typeof keys.decision | typeof keys.question | 'raised_at' | 'title' | 'options' | 'generated'>;
type Details = Pick<DecisionPage,
  | 'parent_id' | 'thread_id' | 'raised_late' | 'scope' | typeof keys.project | 'tags' | 'ticket_id' | 'ticket_title'
  | 'stage' | typeof keys.priority | 'raised_by' | 'agent_recommendation' | 'context' | 'risk' | 'redactions' | typeof keys.request
>;
export type RaiseDecision = Core & Partial<Details> & { readonly node: string };

/** Create a stable id from the facts of the raise. The board gives the decision number under its lock. */
export const raised = (input: RaiseDecision): Result<CapturedDecision, string> => {
  const { node, decision, raised_at, title, question, options, generated } = input;
  const at = raised_at ?? generated.at;
  const time = Date.parse(at);
  if (!Number.isSafeInteger(time) || time < 0 || time > MAX_TIME) return err('the decision page time is invalid');
  const hex = createHash('sha256').update(JSON.stringify([node, decision, at, title, question])).digest('hex');
  const suffix = encode(BigInt(time), 10) + encode(BigInt(`0x${hex.slice(0, 20)}`), 16);
  return renderDecisionPage({
    type: decisionPages.type,
    title,
    schema_version: decisionPages.version,
    id: `${decisionPages.idPrefix}${suffix}`,
    thread_id: input.thread_id ?? `${decisionPages.threadPrefix}${suffix}`,
    parent_id: input.parent_id ?? null,
    decision,
    raised_at,
    resolved_at: null,
    raised_late: input.raised_late ?? false,
    scope: input.scope ?? null,
    project: input.project ?? null,
    tags: input.tags ?? [],
    ticket_id: input.ticket_id ?? null,
    ticket_title: input.ticket_title ?? null,
    stage: input.stage ?? null,
    priority: input.priority ?? null,
    raised_by: input.raised_by ?? null,
    question,
    options,
    agent_recommendation: input.agent_recommendation ?? null,
    context: input.context ?? null,
    risk: input.risk ?? null,
    response: null,
    resolved_by: null,
    decider: null,
    redactions: input.redactions ?? 0,
    request: input.request ?? null,
    prediction: null,
    outcome: null,
    generated,
  });
};

export type ResolveDecision = Pick<DecisionPage, 'response' | 'decider'> &
  { readonly resolved_at: string; readonly resolved_by: NonNullable<DecisionPage['resolved_by']> } &
  Partial<Pick<DecisionPage, typeof keys.request | 'redactions'>>;

/** End a page once. Do not alter the facts of the raise. */
export const resolved = (page: DecisionPage, input: ResolveDecision): Result<CapturedDecision, string> => {
  if (page.resolved_at !== null) return err('the decision page already has an end');
  const { resolved_at, response, resolved_by, decider } = input;
  return renderDecisionPage({
    ...page, resolved_at, response, resolved_by, decider,
    request: input.request === undefined ? page.request : input.request,
    redactions: input.redactions ?? page.redactions,
  });
};
