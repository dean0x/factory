import { describe, expect, it } from 'vitest';
import { parseReport, reportSchema, type NodeReport } from '../../src/comms/report-schema.js';
import { reportLimits, schemaIds } from '../../src/names.js';

/**
 * The report document is a contract between two nodes: a parent reads the file of a child. The tests write the keys as text, so
 * a rename of a key in the source breaks them.
 */

const worker = {
  id: 'alpha',
  project: 'acme-web',
  state: 'busy',
  contextPct: 41,
  activityAt: '2026-11-13T10:00:00.000Z',
  workItem: { state: 'known', item: 'B-3' },
  idle: false,
};

const child = {
  id: 'web',
  address: 'file:///h/acme/web',
  state: 'ok',
  reason: null,
  counts: { workers: 2, inProgress: 1, requests: 0, children: 0 },
  age: 12,
};

const document = (): Record<string, unknown> => ({
  schema: schemaIds.report,
  schemaVersion: 1,
  id: 'acme',
  layer: 2,
  factoryVersion: '1.2.3',
  cursor: null,
  workers: [worker],
  board: {
    states: [{ name: 'open', count: 4 }],
    statesOmitted: 0,
    fields: [{ field: 'priority', values: [{ name: 'high', count: 1 }], valuesOmitted: 0 }],
  },
  inProgress: [{ id: 'B-3', title: 'Build the page', state: 'open', track: 'web', stage: 'build' }],
  requests: [{ id: 'D-4', title: 'Pick a theme', origin: 'acme#D-4' }],
  events: [],
  children: [child],
});

const parsed = (change: (doc: Record<string, unknown>) => void): ReturnType<typeof parseReport> => {
  const doc = document();
  change(doc);
  return parseReport(doc);
};

const failureOf = (result: ReturnType<typeof parseReport>): string => {
  if (result.ok) throw new Error('the report should not parse');
  return result.error;
};

describe('the report document', () => {
  it('holds the keys of the digest and nothing else', () => {
    const result = parseReport(document());
    expect(result.ok).toBe(true);
    expect(Object.keys(reportSchema.shape).sort()).toEqual(
      [
        'schema',
        'schemaVersion',
        'id',
        'layer',
        'factoryVersion',
        'cursor',
        'workers',
        'board',
        'inProgress',
        'requests',
        'events',
        'children',
      ].sort(),
    );
  });

  it('returns the document with its values', () => {
    const result = parseReport(document());
    if (!result.ok) throw new Error(result.error);
    const report: NodeReport = result.value;
    expect(report.id).toBe('acme');
    expect(report.cursor).toBeNull();
    expect(report.events).toEqual([]);
    expect(report.requests[0]?.origin).toBe('acme#D-4');
  });

  it('accepts a node with no worker, no item, no request and no child', () => {
    const result = parsed((doc) => {
      doc['workers'] = [];
      doc['inProgress'] = [];
      doc['requests'] = [];
      doc['children'] = [];
      doc['board'] = { states: [], statesOmitted: 0, fields: [] };
    });
    expect(result.ok).toBe(true);
  });

  it('keeps the report schema version at 1, and refuses another number', () => {
    expect(reportLimits.schemaVersion).toBe(1);
    expect(failureOf(parsed((doc) => (doc['schemaVersion'] = 2)))).toContain('schemaVersion');
  });

  it('refuses a cursor and an event, which this version never sets', () => {
    expect(parsed((doc) => (doc['cursor'] = 'abc')).ok).toBe(false);
    expect(parsed((doc) => (doc['events'] = [{ kind: 'merged' }])).ok).toBe(false);
  });

  it('refuses a layer outside the layers of a node', () => {
    expect(parsed((doc) => (doc['layer'] = 0)).ok).toBe(false);
    expect(parsed((doc) => (doc['layer'] = 17)).ok).toBe(false);
    expect(parsed((doc) => (doc['layer'] = 1.5)).ok).toBe(false);
  });
});

describe('the fields and the sizes of a report', () => {
  it('reads a document with a field that is not in the list, and drops that field', () => {
    const extra = { later: 'SENTINEL-VALUE' };
    const result = parseReport({ ...document(), ...extra, workers: [{ ...worker, ...extra }], children: [{ ...child, ...extra }] });
    expect(result).toEqual({ ok: true, value: document() });
  });

  it('reads a list and a text of any length', () => {
    const requests = Array.from({ length: 501 }, (_, at) => ({ id: `D-${at}`, title: 'x'.repeat(201), origin: `acme#D-${at}` }));
    expect(parseReport({ ...document(), requests })).toEqual({ ok: true, value: { ...document(), requests } });
  });

  it('refuses a count that is negative or fractional', () => {
    const board = (count: number): unknown => ({ states: [{ name: 'open', count }], statesOmitted: 0, fields: [] });
    expect(parsed((doc) => (doc['board'] = board(-1))).ok).toBe(false);
    expect(parsed((doc) => (doc['board'] = board(1.5))).ok).toBe(false);
    expect(parsed((doc) => (doc['board'] = board(0))).ok).toBe(true);
  });

  it('refuses a number of left-out rows that is missing, negative or fractional', () => {
    const board = (statesOmitted: unknown, valuesOmitted: unknown): unknown => ({
      states: [],
      statesOmitted,
      fields: [{ field: 'lane', values: [], valuesOmitted }],
    });
    expect(parsed((doc) => (doc['board'] = board(3, 4))).ok).toBe(true);
    for (const bad of [-1, 1.5, '3', null]) {
      expect(parsed((doc) => (doc['board'] = board(bad, 0))).ok, `statesOmitted ${String(bad)}`).toBe(false);
      expect(parsed((doc) => (doc['board'] = board(0, bad))).ok, `valuesOmitted ${String(bad)}`).toBe(false);
    }
    expect(parsed((doc) => (doc['board'] = { states: [], fields: [] })).ok).toBe(false);
    expect(parsed((doc) => (doc['board'] = { states: [], statesOmitted: 0, fields: [{ field: 'lane', values: [] }] })).ok).toBe(false);
  });
});

describe('the work item of a worker row', () => {
  const rowParses = (workItem: unknown): boolean => parsed((doc) => (doc['workers'] = [{ ...worker, workItem }])).ok;

  it.each([
    ['a known work item with an item', { state: 'known', item: 'B-3' }],
    ['a known work item with no open work', { state: 'known', item: null }],
    ['an unknown work item', { state: 'unknown' }],
  ])('accepts %s', (_name, workItem) => {
    expect(rowParses(workItem)).toBe(true);
  });

  it.each([
    ['a known work item with no item key', { state: 'known' }],
    ['a bare string', 'B-3'],
    ['null', null],
    ['no value', undefined],
    ['an empty object', {}],
    ['another state word', { state: 'none', item: null }],
    ['an item that is not text', { state: 'known', item: 3 }],
  ])('refuses %s', (_name, workItem) => {
    expect(rowParses(workItem)).toBe(false);
  });
});

describe('the child row (final in this version)', () => {
  const rowParses = (row: unknown): boolean => parsed((doc) => (doc['children'] = [row])).ok;

  it('holds id, address, state, reason, counts and age', () => {
    expect(Object.keys(child).sort()).toEqual(['address', 'age', 'counts', 'id', 'reason', 'state']);
    expect(rowParses(child)).toBe(true);
  });

  it.each(['ok', 'unknown', 'mismatch'])('accepts the state %s', (state) => {
    expect(rowParses({ ...child, state })).toBe(true);
  });

  it('refuses any other state, also the word dead', () => {
    expect(rowParses({ ...child, state: 'dead' })).toBe(false);
    expect(rowParses({ ...child, state: '' })).toBe(false);
  });

  it('accepts an unknown row with a reason, no counts and the age of the file', () => {
    expect(rowParses({ ...child, state: 'unknown', reason: 'the report is not valid', counts: null, age: 90 })).toBe(true);
  });

  it('accepts a row with no age, and refuses a negative or fractional age', () => {
    expect(rowParses({ ...child, age: null })).toBe(true);
    expect(rowParses({ ...child, age: -1 })).toBe(false);
    expect(rowParses({ ...child, age: 0.5 })).toBe(false);
  });

  it('refuses a row that leaves a key out, so that a later version can not change the row', () => {
    for (const key of Object.keys(child)) {
      const { [key]: _left, ...rest } = child as Record<string, unknown>;
      expect(rowParses(rest), key).toBe(false);
    }
  });

  it('refuses counts with a missing key', () => {
    expect(rowParses({ ...child, counts: { workers: 1, inProgress: 0, requests: 0 } })).toBe(false);
  });

  it('refuses an id that is not a slug', () => {
    expect(rowParses({ ...child, id: '../up' })).toBe(false);
  });
});

describe('parseReport', () => {
  it.each([[null], [undefined], ['text'], [7], [[]]])('returns an error, and never throws, for %j', (input) => {
    const result = parseReport(input);
    expect(result.ok).toBe(false);
  });

  it('names the key path of a fault and not the rejected value', () => {
    const message = failureOf(parsed((doc) => (doc['layer'] = 'SECRET-LAYER')));
    expect(message).toContain('layer');
    expect(message).not.toContain('SECRET-LAYER');
  });

  it('does not change the input', () => {
    const doc = document();
    const before = JSON.stringify(doc);
    parseReport(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});
