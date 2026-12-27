import { z } from 'zod';
import { slug } from '../config/primitives.js';
import { err, ok, type Result } from '../core/result.js';
import { describeIssues } from '../core/zod.js';
import { layers, reportKeys, reportLimits, reportWords, schemaIds } from '../names.js';

/**
 * The report of a node (design 5.4) as a contract between two nodes: the fields that a node writes, and the fields that a parent node
 * reads from the report file of a child. A file with a missing field or with a field of another type gives no field to a row. The
 * reader drops a field that is not in the list.
 *
 * The child row is final in this version of the report: `id`, `address`, `state`, `reason`, `counts` and `age`. A later change
 * of the reader or of the tree view adds no key to it, so the schema version stays 1.
 */

const doc = reportKeys.doc;
const workerKeys = reportKeys.worker;
const workItemKeys = reportKeys.workItem;
const workItemStates = reportWords.workItemStates;
const boardKeys = reportKeys.board;
const tallyKeys = reportKeys.tally;
const fieldKeys = reportKeys.field;
const itemKeys = reportKeys.item;
const requestKeys = reportKeys.request;
const childKeys = reportKeys.child;
const countKeys = reportKeys.counts;

const text = z.string();
const count = z.number().int().min(0);

/**
 * What the board says of the work of a worker. A known work item holds the item, or null for a worker with no open work. An unknown
 * work item has no item key. So null has one meaning only: no open work.
 */
const workItemSchema = z.discriminatedUnion(workItemKeys.state, [
  z.object({ [workItemKeys.state]: z.literal(workItemStates.known), [workItemKeys.item]: text.nullable() }),
  z.object({ [workItemKeys.state]: z.literal(workItemStates.unknown) }),
]);

const workerSchema = z.object({
  [workerKeys.id]: slug,
  [workerKeys.project]: text,
  [workerKeys.state]: z.enum(reportWords.workerStates),
  [workerKeys.contextPct]: z.number().nullable(),
  [workerKeys.activityAt]: z.iso.datetime().nullable(),
  [workerKeys.workItem]: workItemSchema,
  [workerKeys.idle]: z.boolean(),
});

const tallySchema = z.object({ [tallyKeys.name]: text, [tallyKeys.count]: count });

const tallies = z.array(tallySchema);

const fieldSchema = z.object({
  [fieldKeys.field]: text,
  [fieldKeys.values]: tallies,
  [fieldKeys.valuesOmitted]: count,
});

const boardSchema = z.object({
  [boardKeys.states]: tallies,
  [boardKeys.statesOmitted]: count,
  [boardKeys.fields]: z.array(fieldSchema),
});

const itemSchema = z.object({
  [itemKeys.id]: text,
  [itemKeys.title]: text,
  [itemKeys.state]: text,
  [itemKeys.track]: text.nullable(),
  [itemKeys.stage]: text.nullable(),
});

const requestSchema = z.object({
  [requestKeys.id]: text,
  [requestKeys.title]: text.nullable(),
  [requestKeys.origin]: text,
});

const countsSchema = z.object({
  [countKeys.workers]: count,
  [countKeys.inProgress]: count,
  [countKeys.requests]: count,
  [countKeys.children]: count,
});

const childSchema = z.object({
  [childKeys.id]: slug,
  [childKeys.address]: text,
  [childKeys.state]: z.enum([reportWords.childStates.ok, reportWords.childStates.unknown, reportWords.childStates.mismatch]),
  [childKeys.reason]: text.nullable(),
  [childKeys.counts]: countsSchema.nullable(),
  [childKeys.age]: count.nullable(),
});

/**
 * The report document. The version of the schema is 1. The cursor is null and the list of events is empty. A version
 * that sets them has a higher schema version.
 */
export const reportSchema = z.object({
  [doc.schema]: z.literal(schemaIds.report),
  [doc.schemaVersion]: z.literal(reportLimits.schemaVersion),
  [doc.id]: slug,
  [doc.layer]: z.number().int().min(layers.coordinator).max(layers.max),
  [doc.factoryVersion]: text,
  [doc.cursor]: z.null(),
  [doc.workers]: z.array(workerSchema),
  [doc.board]: boardSchema,
  [doc.inProgress]: z.array(itemSchema),
  [doc.requests]: z.array(requestSchema),
  [doc.events]: z.tuple([]),
  [doc.children]: z.array(childSchema),
});

/** The report document of one node. */
export type NodeReport = z.infer<typeof reportSchema>;
export type ReportWorker = NodeReport[typeof doc.workers][number];
export type ReportWorkItem = ReportWorker[typeof workerKeys.workItem];
export type ReportBoard = NodeReport[typeof doc.board];
export type ReportItem = NodeReport[typeof doc.inProgress][number];
export type ReportRequest = NodeReport[typeof doc.requests][number];
/** The row of one direct child of the node. */
export type ReportChild = NodeReport[typeof doc.children][number];
/** The counts of a child row, from the report of that child. */
export type ReportCounts = NonNullable<ReportChild[typeof childKeys.counts]>;

/**
 * Check a value against the report schema. The error is the key path and the broken rule of each fault, at most five. The
 * check never throws, and it does not change the input.
 */
export const parseReport = (input: unknown): Result<NodeReport, string> => {
  const parsed = reportSchema.safeParse(input);
  return parsed.success ? ok(parsed.data) : err(describeIssues(parsed.error));
};
