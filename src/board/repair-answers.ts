import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { decisionPlaceOf, readScopedDecisions, type DecisionRecord } from '../core/owner-record.js';
import { ok } from '../core/result.js';
import { decisionLogKeys, decideProof, files, requestWords, roles } from '../names.js';
import { decisionRecordIdOf } from '../state/decision-path.js';
import type { AnswerNotes, CheckRepair, RepairFile, RepairSide } from '../state/repair.js';
import { proofOf, recheckRequest, requestStateOf } from './decide.js';
import { parseDecisionLog, parseWaiting, type DecisionLogDoc, type WaitingDoc } from './files.js';
import type { RequestLinkRules } from './requests.js';

type RequestDocs = { readonly waiting: WaitingDoc; readonly log: DecisionLogDoc };
const EMPTY_DOCS: RequestDocs = { waiting: { top: {}, items: [] }, log: { top: {}, rows: [] } };
const NO_ANSWERS: AnswerNotes = { orphaned: [], retry: false };

type RepairFiles = ReadonlyMap<string, RepairFile>;

const readRequestDocs = async (view: RepairFiles, side: RepairSide): Promise<CliResult<RequestDocs>> => {
  const waitingText = await (view.get(files.waiting)?.readText(side) ?? ok(null));
  if (!waitingText.ok) return waitingText;
  const waiting = waitingText.value === null ? ok(EMPTY_DOCS.waiting) : parseWaiting(waitingText.value);
  if (!waiting.ok) return waiting;
  const logText = await (view.get(files.decisionLog)?.readText(side) ?? ok(null));
  if (!logText.ok) return logText;
  const log = logText.value === null ? ok(EMPTY_DOCS.log) : parseDecisionLog(logText.value);
  return log.ok ? ok({ waiting: waiting.value, log: log.value }) : log;
};

/** Use the rows independently: a stop between writes can leave an id in neither file or in both. */
const requestRowsOf = ({ waiting, log }: RequestDocs): ReadonlyMap<string, string> => {
  const rows = new Map<string, string>();
  for (const { id, record } of waiting.items) rows.set(id, JSON.stringify([record]));
  for (const { id, record } of log.rows) if (id !== null) rows.set(id, `${rows.get(id) ?? ''}${JSON.stringify([record])}`);
  return rows;
};

const answerAtHead = (head: RequestDocs, record: DecisionRecord, rules: RequestLinkRules | undefined): 'open' | 'answered' | 'missing' => {
  const { id, hash, option, at } = record;
  const state = requestStateOf(head.waiting, head.log, id);
  if (!state.ok) return 'missing';
  if (state.value.kind === 'open') {
    const request = recheckRequest(head.waiting, head.log, id, hash);
    return request.ok && request.value.options.some(({ key }) => key === option) ? 'open' : 'missing';
  }
  if (state.value.kind !== 'answered') return 'missing';
  const proof = proofOf(id, ok(head), ok({ record }), rules);
  const row = head.log.rows.find((item) => item.id === id)?.record;
  return proof.kind === decideProof.record && proof.optionText !== null && row?.[decisionLogKeys.by] === roles.owner &&
    row[decisionLogKeys.decision] === option && state.value.date === at.slice(0, 10) ? 'answered' : 'missing';
};

export const repairAnswerCheck = (deps: Deps, home: string, node: string, rules: RequestLinkRules | undefined): CheckRepair =>
  async (view, undo) => {
    const head = await readRequestDocs(view, 'last-commit');
    const disk = await readRequestDocs(view, 'disk');
    const oldRows = head.ok ? requestRowsOf(head.value) : new Map<string, string>();
    const newRows = disk.ok ? requestRowsOf(disk.value) : new Map<string, string>();
    const known = new Set([...oldRows.keys(), ...newRows.keys()]);
    const affected = new Set([...known].filter((id) => oldRows.get(id) !== newRows.get(id)));
    const recordedIds = new Set<string>();
    let changed = false;
    for (const [path, file] of view) {
      if (path === files.waiting || path === files.decisionLog) {
        changed ||= file.changedOnDisk;
        continue;
      }
      const id = decisionRecordIdOf(path);
      if (id === undefined) continue;
      if (file.present) recordedIds.add(id);
      if (file.changedOnDisk) {
        changed = true;
        affected.add(id);
      }
    }
    const unproved = changed && (!head.ok || !disk.ok);
    const scope = affected.size === 0 ? `the changed ${requestWords.requests}` : [...affected].sort().join(', ');
    const check = undo && (unproved || affected.size > 0);
    const place = await decisionPlaceOf(deps, home, node);
    if (!place.ok || place.value.path === null) {
      if (!check) return ok(NO_ANSWERS);
      const reason = place.ok ? 'has no place' : `cannot be found: ${place.error.message}`;
      return failure(`the ${roles.owner} store ${reason}; cannot check ${scope}`);
    }
    const records = await readScopedDecisions(deps, place.value);
    if (!records.ok) return check ? failure(`cannot read the ${roles.owner} store for ${scope}: ${records.error}`) : ok(NO_ANSWERS);
    if (unproved && undo && !head.ok && records.value.length > 0) {
      return failure(`cannot check the changed ${requestWords.requests} for ${roles.owner} answers in ${files.waiting} or ${files.decisionLog}`);
    }
    const orphaned: string[] = [];
    let retry = false;
    for (const record of records.value) {
      const id = record.id;
      if (head.ok && disk.ok && !known.has(id) && !recordedIds.has(id)) {
        orphaned.push(id);
        continue;
      }
      if (!head.ok) continue;
      const answer = answerAtHead(head.value, record, rules);
      // If the files cannot be compared, check each saved answer against the last commit.
      if (check && (unproved || affected.has(id)) && answer === 'missing') {
        return failure(`cannot undo ${id}: the last commit does not hold the ${requestWords.request} or complete ${roles.owner} answer for the saved choice. ` +
          `The saved record can be older than this edit. Keep the board files as they are. ` +
          `Look for the ${requestWords.request} in ${files.waiting} and ${files.decisionLog} in the last commit.`);
      }
      retry ||= answer === 'open';
    }
    return ok({ orphaned: orphaned.sort(), retry });
  };
