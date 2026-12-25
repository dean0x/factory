import type { Deps, PathInfo } from '../core/deps.js';
import { leadsToUserClaudeFolder } from '../core/paths.js';
import { childReasons, reportKeys, reportLimits } from '../names.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { checkFileAddress } from './address.js';
import { parseReport, type NodeReport } from './report-schema.js';

/** One of the fixed reasons of a child row. No reason holds text of the child. */
export type ChildReason = (typeof childReasons)[keyof typeof childReasons];

/**
 * What a read of the report file of a child finds. `read` holds the report, which passed every check. `unknown` holds one fixed
 * reason and never text of the file. `age` is the age of the file in whole seconds, or null when no file was seen.
 * `bytes` is the count of bytes that the call read, for a budget of reads. `source` is the path of the report file, or null for an
 * address that is not valid.
 */
export type ChildReportRead =
  | { readonly state: 'read'; readonly report: NodeReport; readonly age: number; readonly bytes: number; readonly source: string }
  | {
      readonly state: 'unknown';
      readonly reason: ChildReason;
      readonly age: number | null;
      readonly bytes: number;
      readonly source: string | null;
    };

const unknown = (reason: ChildReason, source: string | null, age: number | null, bytes: number): ChildReportRead => ({
  state: 'unknown',
  reason,
  age,
  bytes,
  source,
});

/** The byte cap of one read: the smaller of the cap of a report and the cap of the call. A cap that is not a positive whole number reads nothing. */
const capOf = (maxBytes: number): number =>
  Number.isSafeInteger(maxBytes) && maxBytes > 0 ? Math.min(reportLimits.maxBytes, maxBytes) : 0;

/**
 * True when the read refused the file only for the cap of the call: the call gave fewer bytes than the cap of one report, and the file
 * is larger than that. Then the budget of the caller is the cause, not the file, and the caller gives the reason of its own cap.
 */
export const isOverCallCap = (read: ChildReportRead, maxBytes: number): boolean =>
  read.state === 'unknown' && read.reason === childReasons.reportTooLarge && capOf(maxBytes) < reportLimits.maxBytes;

/** The age in whole seconds, at least 0 and at most the largest number that a report holds. */
const ageOf = (deps: Deps, info: PathInfo): number => {
  const seconds = Math.floor((deps.now().getTime() - info.mtimeMs) / 1000);
  return Math.min(reportLimits.maxNumber, Math.max(0, seconds));
};

/** The reason of the first fault of the factory folder, the outbox folder and the report file, in that order, or null. */
const pathFault = async (deps: Deps, layout: Layout): Promise<ChildReason | null> => {
  for (const [path, kind] of [[layout.stateDir, 'dir'], [layout.outboxDir, 'dir'], [layout.reportFile, 'file']] as const) {
    const seen = await deps.fs.stat(path);
    if (!seen.ok) return childReasons.reportUnreadable;
    if (seen.value === null) return childReasons.noReport;
    if (seen.value !== kind) return childReasons.reportWrongKind;
  }
  return null;
};

/** True when the document is a mapping with a whole number in its version key that is higher than the version that this program reads. */
const isNewer = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const version = (value as Readonly<Record<string, unknown>>)[reportKeys.doc.schemaVersion];
  return typeof version === 'number' && Number.isInteger(version) && version > reportLimits.schemaVersion;
};

/**
 * Read the report file of a child node (design 5.4). The address must be a clean `file://` address. The factory folder and the outbox
 * folder must be folders, and the report file a plain file; a link at each of them is followed, but not into the user settings folder
 * of Claude Code. The file is opened once, and its size is checked on the open handle before one byte is read from it. It has at most
 * the smaller of `maxBytes` and `reportLimits.maxBytes` bytes, is UTF-8 text and valid JSON, and passes the report schema. A document
 * with a newer schema version is not read further.
 *
 * Every fault is an `unknown` value with one fixed reason, and the text of a faulty file is dropped before any parse. `bytes` counts
 * what the call read from the open file, also when the read or the decode failed. A reason never holds a path, a key name, a message
 * of a check or any other text of the child. The call never throws.
 */
export const readChildReport = async (deps: Deps, address: string, maxBytes: number): Promise<ChildReportRead> => {
  const checked = checkFileAddress(address);
  if (!checked.ok) return unknown(childReasons.addressInvalid, null, null, 0);
  const layout = layoutOf(checked.value);
  const source = layout.reportFile;

  if (await leadsToUserClaudeFolder(deps, source)) return unknown(childReasons.reportUnreadable, source, null, 0);
  const fault = await pathFault(deps, layout);
  if (fault !== null) return unknown(fault, source, null, 0);
  const real = await deps.fs.realpath(source);
  if (!real.ok) return unknown(childReasons.reportUnreadable, source, null, 0);
  const opened = await deps.fs.openChecked(real.value, { uid: null, access: 'content', maxBytes: capOf(maxBytes), decode: 'fatal' });
  if (!opened.ok) return unknown(childReasons.reportUnreadable, source, null, 0);

  const read = opened.value;
  if (read.state === 'absent') return unknown(childReasons.noReport, source, null, 0);
  if (read.state === 'link') return unknown(childReasons.reportUnreadable, source, null, 0);
  if (read.state === 'refused' && read.fault === 'wrong-kind') return unknown(childReasons.reportWrongKind, source, null, 0);

  const age = ageOf(deps, read.info);
  if (read.state === 'refused') return unknown(childReasons.reportTooLarge, source, age, read.bytes);
  if (read.state === 'unreadable' || read.text === null) return unknown(childReasons.reportUnreadable, source, age, read.bytes);

  const { bytes } = read;
  const json = parseJsonText(read.text);
  if (!json.ok) return unknown(childReasons.reportNotJson, source, age, bytes);
  if (isNewer(json.value)) return unknown(childReasons.reportNewer, source, age, bytes);
  const report = parseReport(json.value);
  if (!report.ok) return unknown(childReasons.reportInvalid, source, age, bytes);
  return { state: 'read', report: report.value, age, bytes, source };
};
