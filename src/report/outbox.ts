import type { CliResult } from '../cli/errors.js';
import type { NodeReport } from '../comms/report-schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { writeInFolder } from '../core/safe-write.js';
import { files, privateFile, reportLimits, roles } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { reportTextOf } from './build.js';

/**
 * What a call of `writeReportFile` did: it wrote the report file, or it wrote nothing because the node has no factory folder.
 */
export type ReportWrite = 'written' | 'skipped';

/**
 * Write the report of the node to its report file in the outbox folder of the factory folder. The file has mode 600, and a new
 * folder has mode 700. The write is atomic: a reader sees the old file or the new file, never a part. A node with no factory folder
 * gets no file, and the folder is never made (`skipped`). If the parent can not read a report of this size, the write gives a
 * warning. A fault is a failure (exit 1), and the older file stays as it was.
 */
export const writeReportFile = async (deps: Deps, home: string, report: NodeReport): Promise<CliResult<ReportWrite>> => {
  const layout = layoutOf(home);
  const state = await deps.fs.stat(layout.stateDir);
  if (!state.ok) return state;
  if (state.value === null) return ok('skipped');
  const text = reportTextOf(report);
  const written = await writeInFolder(
    deps,
    { folder: layout.outboxDir, name: files.report, mode: privateFile.fileMode, folderMode: privateFile.folderMode },
    text,
  );
  if (!written.ok) return written;
  if (Buffer.byteLength(text) > reportLimits.maxBytes) deps.warn(`The parent ${roles.node} can not read a report of this size.`);
  return ok('written');
};
