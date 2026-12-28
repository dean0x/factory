import { describe, expect, it } from 'vitest';
import type { CliError, CliResult } from '../../src/cli/errors.js';
import type { NodeReport } from '../../src/comms/report-schema.js';
import { layers, reportLimits, schemaIds } from '../../src/names.js';
import { reportTextOf } from '../../src/report/build.js';
import { writeReportFile } from '../../src/report/outbox.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, withFailingWrites, type FakeDeps } from '../helpers/fake-deps.js';

const HOME = '/w/node';
const LAYOUT = layoutOf(HOME);

const REPORT: NodeReport = {
  schema: schemaIds.report,
  schemaVersion: reportLimits.schemaVersion,
  id: 'alpha',
  layer: layers.coordinator,
  factoryVersion: '1.0.0',
  cursor: null,
  workers: [],
  board: { states: [], statesOmitted: 0, fields: [] },
  inProgress: [],
  requests: [],
  events: [],
  children: [],
};

const nodeWithOutbox = (options: Parameters<typeof createFakeDeps>[0] = {}): FakeDeps => {
  const deps = createFakeDeps(options);
  deps.seedDir(HOME);
  deps.seedDir(LAYOUT.stateDir);
  deps.seedDir(LAYOUT.outboxDir);
  return deps;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('the call should have failed');
  return result.error;
};

describe('report file writer', () => {
  it('gives a new folder mode 700 and the file mode 600', async () => {
    const deps = createFakeDeps();
    deps.seedDir(LAYOUT.stateDir);
    expect(await writeReportFile(deps, HOME, REPORT)).toEqual({ ok: true, value: 'written' });
    expect(deps.modes.get(LAYOUT.outboxDir)).toBe(0o700);
    expect(deps.modes.get(LAYOUT.reportFile)).toBe(0o600);
  });

  it('writes the report to the file that a link leads to', async () => {
    const deps = nodeWithOutbox({ links: { [LAYOUT.reportFile]: '/outside/report' } });
    deps.seed('/outside/report', 'old text\n');
    expect(await writeReportFile(deps, HOME, REPORT)).toEqual({ ok: true, value: 'written' });
    expect(deps.files.get('/outside/report')).toBe(reportTextOf(REPORT));
    expect([...deps.files.keys()]).toEqual(['/outside/report']);
  });

  it('writes the full report and warns once when the parent node can not read a report of this size', async () => {
    const deps = nodeWithOutbox();
    const report = { ...REPORT, requests: [{ id: '1', title: 'é'.repeat(reportLimits.maxBytes / 2), origin: 'alpha' }] };
    const text = reportTextOf(report);
    expect(text.length).toBeLessThan(reportLimits.maxBytes);
    expect(await writeReportFile(deps, HOME, report)).toEqual({ ok: true, value: 'written' });
    expect(deps.files.get(LAYOUT.reportFile)).toBe(text);
    expect(deps.warned).toEqual(['The parent node can not read a report of this size.']);
  });

  it('gives a failure, and leaves the older file, when the write fails', async () => {
    const deps = nodeWithOutbox();
    deps.seed(LAYOUT.reportFile, 'old text\n');
    const error = errorOf(await writeReportFile(withFailingWrites(deps, () => true), HOME, REPORT));
    expect(error).toMatchObject({ kind: 'failure', message: expect.stringContaining('disk full') });
    expect(deps.files.get(LAYOUT.reportFile)).toBe('old text\n');
  });
});
