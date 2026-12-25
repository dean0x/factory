import type { CliResult } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { decisionLogKeys, files } from '../names.js';
import type { FindLostAnswers, LostAnswer, ReadRepairText, RepairSide } from '../state/repair.js';
import { parseDecisionLog, type DecisionRow } from './files.js';

const rowsOf = async (readText: ReadRepairText, side: RepairSide): Promise<CliResult<readonly DecisionRow[]>> => {
  const text = await readText(files.decisionLog, side);
  if (!text.ok) return text;
  if (text.value === null) return ok([]);
  const log = parseDecisionLog(text.value);
  return log.ok ? ok(log.value.rows) : log;
};

const textAt = (row: DecisionRow, key: string): string | null => {
  const value = row.record[key];
  return typeof value === 'string' ? value : null;
};

const answerOf = (row: DecisionRow): LostAnswer => ({
  item: textAt(row, decisionLogKeys.item) ?? row.id ?? '',
  decision: textAt(row, decisionLogKeys.decision) ?? '',
});

/**
 * The answers of the decision log on disk that the last commit does not hold as they are. A log of the last commit that can not be read
 * holds no answer. A log on disk that can not be read gives null.
 */
export const findLostAnswers: FindLostAnswers = async (readText) => {
  const disk = await rowsOf(readText, 'disk');
  if (!disk.ok) return null;
  const committed = await rowsOf(readText, 'last-commit');
  const kept = new Set((committed.ok ? committed.value : []).map(({ record }) => JSON.stringify(record)));
  return disk.value.filter(({ record }) => !kept.has(JSON.stringify(record))).map(answerOf);
};
