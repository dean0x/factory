import { join, relative } from 'node:path';
import { proofOf, recheckRequest, requestStateOf } from '../board/decide.js';
import { decisionRecordPath } from '../board/decision-record.js';
import { parseDecisionLog, parseWaiting, type DecisionLogDoc, type WaitingDoc } from '../board/files.js';
import type { RequestLinkRules } from '../board/requests.js';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import {
  GIT_ENTRY, changeStateIndex, isFileMode, readStateIndex, requireGitAccepts, requireNoStateFilters, requireStateConfigSafe,
  requireStateRepoReady, sameEntry, stateBlobId, stateBlobTextOf, stateEntriesForCommit, stateFileBlobId, stateHeadOf, stateRepairStatusOf,
  type IndexEntry, type StateEntries, type StateRepoReady, type TreeEntry,
} from '../core/git.js';
import { decisionPlaceOf, readScopedDecisions, type DecisionRecord } from '../core/owner-record.js';
import { ok } from '../core/result.js';
import { LINK_REMEDY, requireNoLinks, shownPath } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { commandLines, decisionLogKeys, decideProof, dirs, files, keptTexts, maxFileBytes, roles, stateRepair } from '../names.js';
import { keepText, pruneKeptTexts } from './kept-texts.js';
import { type Layout, stateRel } from './layout.js';
import { saveState, type SaveFile } from './save.js';
import { withStateLock } from './state-lock.js';

const REQUIRED = [files.board, files.waiting, files.decisionLog] as const;
const FIXED: readonly string[] = [...REQUIRED, stateRel.profileLog];
const RECORD_NAME = /^(\d{4}-\d{2}-\d{2})-d-([1-9]\d{0,8})(?:-([a-z0-9][a-z0-9-]{0,39}))?\.md$/u;
const recordIdOf = (path: string): string | undefined => {
  const prefix = `${stateRel.profileDecisions}/`;
  if (!path.startsWith(prefix)) return undefined;
  const [, date, number, title = ''] = RECORD_NAME.exec(path.slice(prefix.length)) ?? [];
  if (date === undefined || number === undefined) return undefined;
  const id = `D-${number}`;
  const canonical = decisionRecordPath({ id, title, at: `${date}T00:00:00Z` });
  return canonical.ok && path === canonical.value ? id : undefined;
};
export const isRepairPath = (path: string): boolean => FIXED.includes(path) || recordIdOf(path) !== undefined;

const foldersOf = (layout: Layout) => [layout.stateDir, join(layout.stateDir, GIT_ENTRY), layout.backupsDir,
  join(layout.stateDir, dirs.profile), join(layout.stateDir, stateRel.profileDecisions)];

const checkFolders = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const folders = foldersOf(layout);
  const plain = await requireNoLinks(deps, layout.home, folders);
  if (!plain.ok) return plain;
  for (const path of folders) {
    const found = await deps.fs.lstat(path);
    if (!found.ok) return found;
    if (found.value !== 'dir' && (found.value !== null || path === layout.stateDir || path === join(layout.stateDir, GIT_ENTRY))) {
      return failure(`${shownPath(relative(layout.home, path))} is not a plain folder`);
    }
  }
  return ok(undefined);
};

const badFile = (path: string, reason: string): CliResult<never> => failure(`cannot repair ${shownPath(path)}: ${reason}`);
const tooLarge = (path: string) => badFile(path, `the text is larger than ${maxFileBytes} bytes`);

interface DiskEntry extends IndexEntry {
  readonly size: number;
  readonly permissions: number;
}

const diskEntryOf = async (deps: Deps, layout: Layout, name: string): Promise<CliResult<DiskEntry | null>> => {
  const path = join(layout.stateDir, name);
  const plain = await requireNoLinks(deps, layout.home, [path]);
  if (!plain.ok) return plain;
  const found = await deps.fs.lstatInfo(path);
  if (!found.ok || found.value === null) return found.ok ? ok(null) : found;
  if (found.value.kind !== 'file') return badFile(name, 'it is not a plain file');
  const { mode, size } = found.value;
  if (size > maxFileBytes) return tooLarge(name);
  const id = await stateFileBlobId(deps, layout.stateDir, name);
  return id.ok ? ok({ id: id.value, mode: (mode & 0o100) !== 0 ? '100755' : '100644', size, permissions: mode }) : id;
};

interface RepairEntry {
  readonly path: string;
  readonly head: TreeEntry | null;
  readonly index: IndexEntry | null;
  readonly disk: DiskEntry | null;
}
interface RepairSurvey {
  readonly head: string | null;
  readonly changed: readonly RepairEntry[];
  readonly other: readonly string[];
  readonly index: StateEntries;
  readonly requestFiles: ReadonlyMap<string, RepairEntry>;
  readonly recordedIds: ReadonlySet<string>;
}

const exactRecordNames = async (deps: Deps, layout: Layout): Promise<CliResult<readonly string[]>> => {
  const folder = join(layout.stateDir, stateRel.profileDecisions);
  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok([]);
  const entries = await deps.fs.list(folder);
  return entries.ok ? ok(entries.value.map((name) => `${stateRel.profileDecisions}/${name}`)) : entries;
};

/** Git omits ignored work tree records. Join the names in Git with the names in the records folder. */
const surveyRepair = async (deps: Deps, layout: Layout): Promise<CliResult<RepairSurvey>> => {
  const folders = await checkFolders(deps, layout);
  if (!folders.ok) return folders;
  const dir = layout.stateDir;
  const git = await requireGitAccepts(deps, dir, commandLines.stateRepair);
  if (!git.ok) return git;
  const config = await requireStateConfigSafe(deps, dir, commandLines.stateRepair, true);
  if (!config.ok) return config;
  const head = await stateHeadOf(deps, dir);
  if (!head.ok) return head;
  const tree = await stateEntriesForCommit(deps, dir, head.value, [...FIXED, stateRel.profileDecisions]);
  if (!tree.ok) return tree;
  const records = await exactRecordNames(deps, layout);
  if (!records.ok) return records;
  const known = [...FIXED, ...tree.value.keys(), ...records.value];
  const plain = await requireNoStateFilters(deps, dir, new Set(known.filter(isRepairPath)), commandLines.stateRepair);
  if (!plain.ok) return plain;
  const status = await stateRepairStatusOf(deps, dir);
  if (!status.ok) return status;
  const names = [...new Set([...known, ...status.value.map(({ path }) => path)])].sort();
  const variant = names.find((name) => !isRepairPath(name) && isRepairPath(name.toLowerCase()));
  if (variant !== undefined) return badFile(variant, 'Git or the work tree uses another letter case');
  const targets = names.filter(isRepairPath);
  const inIndex = await readStateIndex(deps, dir, targets);
  if (!inIndex.ok) return inIndex;
  const changed: RepairEntry[] = [];
  const requestFiles = new Map<string, RepairEntry>();
  const recordedIds = new Set<string>();
  let total = 0;
  for (const path of targets) {
    const headEntry = tree.value.get(path) ?? null;
    const index = inIndex.value.get(path) ?? null;
    const disk = await diskEntryOf(deps, layout, path);
    if (!disk.ok) return disk;
    const entry = { path, head: headEntry, index, disk: disk.value };
    if (path === files.waiting || path === files.decisionLog) requestFiles.set(path, entry);
    const record = recordIdOf(path);
    if (record !== undefined && (headEntry !== null || disk.value !== null)) recordedIds.add(record);
    if (sameEntry(headEntry, index) && sameEntry(headEntry, disk.value)) continue;
    if (changed.length === stateRepair.maxChanged) return failure(`more than ${stateRepair.maxChanged} changed board files`);
    if ((headEntry?.size ?? 0) > maxFileBytes) return tooLarge(path);
    total += (headEntry?.size ?? 0) + (disk.value?.size ?? 0);
    if (total > stateRepair.maxTotalBytes) return failure(`the repair texts exceed ${stateRepair.maxTotalBytes} bytes`);
    changed.push(entry);
  }
  const other = [...new Set(status.value.map(({ path }) => path).filter((path) => !isRepairPath(path)))].sort();
  return ok({ head: head.value, changed, other, index: inIndex.value, requestFiles, recordedIds });
};

interface AnswerNotes {
  readonly orphaned: readonly string[];
  readonly retry: boolean;
}

export interface RepairList {
  readonly changed: readonly string[];
  readonly other: readonly string[];
  readonly answers: AnswerNotes;
}

interface RepairNode {
  readonly node: string;
  readonly rules: RequestLinkRules | undefined;
}

export const listRepair = async (deps: Deps, layout: Layout, node: RepairNode): Promise<CliResult<RepairList>> => {
  const survey = await surveyRepair(deps, layout);
  if (!survey.ok) return survey;
  const answers = await checkAnswers(deps, layout, node, survey.value, [], false);
  return answers.ok ? ok({ changed: survey.value.changed.map(({ path }) => path), other: survey.value.other, answers: answers.value }) : answers;
};

interface RepairText extends RepairEntry {
  readonly before: string | null;
  readonly after: string | null;
}

const diskTextOf = async (deps: Deps, layout: Layout, name: string): Promise<CliResult<string>> => {
  const path = join(layout.stateDir, name);
  const plain = await requireNoLinks(deps, layout.home, [path]);
  if (!plain.ok) return plain;
  const read = await deps.fs.openChecked(path, { uid: deps.uid, maxBytes: maxFileBytes, access: 'content', decode: 'fatal' });
  if (!read.ok) return read;
  const found = read.value;
  if (found.state === 'link') return safetyRefusal(`${shownPath(name)} is a link`, LINK_REMEDY);
  if (found.state === 'opened' && found.text !== null) return ok(found.text);
  if (found.state === 'refused' && found.fault === 'size') return tooLarge(name);
  return badFile(name, 'the file changed or is not readable UTF-8');
};

const readCheckedText = async (
  deps: Deps, layout: Layout, file: RepairEntry, side: 'head' | 'disk',
): Promise<CliResult<string | null>> => {
  const entry = file[side];
  if (entry === null) return ok(null);
  const place = side === 'head' ? 'the last commit' : 'the work tree';
  if (!isFileMode(entry.mode) || entry.size === null) return badFile(file.path, `${place} does not hold a plain file`);
  if (entry.size > maxFileBytes) return tooLarge(file.path);
  const read = side === 'head' ? await stateBlobTextOf(deps, layout.stateDir, entry.id) : await diskTextOf(deps, layout, file.path);
  if (!read.ok) return read;
  const id = await stateBlobId(deps, layout.stateDir, read.value, false);
  if (!id.ok) return id;
  return id.value === entry.id ? read : badFile(file.path, `the text of ${place} changed or is not UTF-8`);
};

/** No copy starts until both versions and the staged entry of every path pass their checks. */
const loadRepairTexts = async (deps: Deps, layout: Layout, changed: readonly RepairEntry[]): Promise<CliResult<readonly RepairText[]>> => {
  const texts: RepairText[] = [];
  for (const file of changed) {
    const { path, head, disk, index } = file;
    if (!sameEntry(index, head) && !sameEntry(index, disk)) {
      return badFile(path, 'the staged entry differs from both the last commit and the work tree');
    }
    const after = await readCheckedText(deps, layout, file, 'head');
    if (!after.ok) return after;
    const before = await readCheckedText(deps, layout, file, 'disk');
    if (!before.ok) return before;
    texts.push({ ...file, before: before.value, after: after.value });
  }
  return ok(texts);
};

type RequestDocs = { readonly waiting: WaitingDoc; readonly log: DecisionLogDoc };
const EMPTY_DOCS: RequestDocs = { waiting: { top: {}, items: [] }, log: { top: {}, rows: [] } };
const NO_ANSWERS: AnswerNotes = { orphaned: [], retry: false };

const readRequestDocs = async (
  deps: Deps, layout: Layout, survey: RepairSurvey, texts: readonly RepairText[], side: 'head' | 'disk',
): Promise<CliResult<RequestDocs>> => {
  const requestText = async (path: string) => {
    const loaded = texts.find((file) => file.path === path);
    if (loaded !== undefined) return ok(side === 'head' ? loaded.after : loaded.before);
    const entry = survey.requestFiles.get(path);
    return entry === undefined ? ok(null) : readCheckedText(deps, layout, entry, side);
  };
  const waitingText = await requestText(files.waiting);
  if (!waitingText.ok) return waitingText;
  const waiting = waitingText.value === null ? ok(EMPTY_DOCS.waiting) : parseWaiting(waitingText.value);
  if (!waiting.ok) return waiting;
  const logText = await requestText(files.decisionLog);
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

const checkAnswers = async (
  deps: Deps, layout: Layout, node: RepairNode, survey: RepairSurvey, texts: readonly RepairText[], undo: boolean,
): Promise<CliResult<AnswerNotes>> => {
  const head = await readRequestDocs(deps, layout, survey, texts, 'head');
  const disk = await readRequestDocs(deps, layout, survey, texts, 'disk');
  const changes = survey.changed.filter((file) => !sameEntry(file.head, file.disk) &&
    (survey.requestFiles.has(file.path) || recordIdOf(file.path) !== undefined));
  const unproved = changes.length > 0 && (!head.ok || !disk.ok);
  const oldRows = head.ok ? requestRowsOf(head.value) : new Map<string, string>();
  const newRows = disk.ok ? requestRowsOf(disk.value) : new Map<string, string>();
  const known = new Set([...oldRows.keys(), ...newRows.keys()]);
  const affected = new Set([...known].filter((id) => oldRows.get(id) !== newRows.get(id)));
  for (const { path } of changes) {
    const id = recordIdOf(path);
    if (id !== undefined) affected.add(id);
  }
  const scope = affected.size === 0 ? 'the changed requests' : [...affected].sort().join(', ');
  const check = undo && (unproved || affected.size > 0);
  const place = await decisionPlaceOf(deps, layout.home, node.node);
  if (!place.ok || place.value.path === null) {
    if (!check) return ok(NO_ANSWERS);
    const reason = place.ok ? 'has no place' : `cannot be found: ${place.error.message}`;
    return failure(`the owner store ${reason}; cannot check ${scope}`);
  }
  const records = await readScopedDecisions(deps, place.value);
  if (!records.ok) return check ? failure(`cannot read the owner store for ${scope}: ${records.error}`) : ok(NO_ANSWERS);
  if (unproved && undo && records.value.length > 0) return failure(`cannot check the changed requests for owner answers in ${files.waiting} or ${files.decisionLog}`);
  const orphaned: string[] = [];
  let retry = false;
  for (const record of records.value) {
    const id = record.id;
    if (head.ok && disk.ok && !known.has(id) && !survey.recordedIds.has(id)) {
      orphaned.push(id);
      continue;
    }
    if (!head.ok) continue;
    const answer = answerAtHead(head.value, record, node.rules);
    if (check && affected.has(id) && answer === 'missing') {
      return failure(`cannot undo ${id}: the last commit does not hold the request or complete owner answer for this owner record`);
    }
    retry ||= answer === 'open';
  }
  return ok({ orphaned: orphaned.sort(), retry });
};

export interface RepairUndo {
  readonly answers: AnswerNotes;
  readonly restored: readonly string[];
  readonly removed: readonly string[];
  readonly left: readonly string[];
  readonly copies: readonly string[];
  readonly problem: string | null;
}

const saveFilesOf = (texts: readonly RepairText[]): SaveFile[] => texts.flatMap<SaveFile>(({ path, after, before, head, disk }) => {
  if (after === null) return before === null ? [] : [{ path, expected: before, remove: true }];
  const permissions = disk?.permissions ?? 0o644;
  const mode = head?.mode === '100755' ? permissions | 0o100 : permissions & ~0o111;
  return [{ path, expected: before, text: after, mode }];
});

const indexOverlap = (index: StateEntries, path: string): boolean =>
  [...index.keys()].some((name) => name.startsWith(`${path}/`) || path.startsWith(`${name}/`));

const resetIndex = async (
  deps: Deps, layout: Layout, texts: readonly RepairText[], ready: StateRepoReady, checkLock: CheckLock,
): Promise<CliResult<void>> => {
  const held = await checkLock();
  if (!held.ok) return held;
  const head = await stateHeadOf(deps, layout.stateDir);
  if (!head.ok) return head;
  if (head.value !== ready.head) return failure('The last state commit changed before the index reset.');
  const locked = () => failure(`The state index is locked (${dirs.state}/${GIT_ENTRY}/index.lock).`);
  const indexLock = await deps.fs.lstat(join(layout.stateDir, GIT_ENTRY, 'index.lock'));
  if (!indexLock.ok) return indexLock;
  if (indexLock.value !== null) return locked();
  const current = await readStateIndex(deps, layout.stateDir, texts.map(({ path }) => path));
  if (!current.ok) return current;
  const changes = new Map<string, IndexEntry | null>();
  for (const { path, index, head } of texts) {
    if (!sameEntry(current.value.get(path), index)) return badFile(path, 'the staged entry changed before the index reset');
    if (head !== null && indexOverlap(current.value, path)) return badFile(path, 'another staged path occupies this name');
    if (!sameEntry(index, head)) changes.set(path, head);
  }
  const reset = await changeStateIndex(deps, layout.stateDir, changes, ready.head);
  if (!reset.ok) return reset;
  return reset.value === 'locked' ? locked() : ok(undefined);
};

const copyAndSave = async (
  deps: Deps, layout: Layout, texts: readonly RepairText[], ready: StateRepoReady, copies: string[], checkLock: CheckLock,
): Promise<CliResult<void>> => {
  if (texts.length === 0) return ok(undefined);
  const suffix = deps.randomHex(8);
  if (!suffix.ok) return suffix;
  for (const [slot, file] of texts.entries()) {
    if (file.before === null) continue;
    const held = await checkLock();
    if (!held.ok) return held;
    const plain = await requireNoLinks(deps, layout.home, [layout.backupsDir]);
    if (!plain.ok) return plain;
    const copied = await keepText(deps, layout.home, `${keptTexts.repair}-${suffix.value}-${slot + 1}-${file.path.replaceAll('/', '_')}`,
      file.before, commandLines.stateRepairUndo);
    if (!copied.ok) return copied;
    copies.push(relative(layout.home, copied.value));
  }
  const reset = await resetIndex(deps, layout, texts, ready, checkLock);
  if (!reset.ok) return reset;
  const saved = await saveState(deps, {
    stateDir: layout.stateDir, ready, files: saveFilesOf(texts), buildCommit: false,
    command: commandLines.stateRepairUndo, message: 'restore board files',
  }, checkLock);
  return saved.kind === 'saved' ? ok(undefined) : { ok: false, error: saved.error };
};

const finishUndo = async (
  deps: Deps, layout: Layout, survey: RepairSurvey, copies: readonly string[], done: CliResult<void>, answers: AnswerNotes,
): Promise<RepairUndo> => {
  const { changed } = survey;
  const restored: string[] = [];
  const removed: string[] = [];
  const left: string[] = [];
  const head = await stateHeadOf(deps, layout.stateDir);
  const index = await readStateIndex(deps, layout.stateDir, changed.map(({ path }) => path));
  for (const file of changed) {
    const disk = await diskEntryOf(deps, layout, file.path);
    if (!head.ok || head.value !== survey.head || !index.ok || !disk.ok ||
      !sameEntry(file.head, index.value.get(file.path)) || !sameEntry(file.head, disk.value)) left.push(file.path);
    else (file.head === null ? removed : restored).push(file.path);
  }
  return { restored, removed, left, copies, problem: done.ok ? null : done.error.message,
    answers: { ...answers, retry: done.ok && left.length === 0 && answers.retry } };
};

export const undoRepair = async (deps: Deps, layout: Layout, node: RepairNode): Promise<CliResult<RepairUndo>> => {
  const plain = await checkFolders(deps, layout);
  if (!plain.ok) return plain;
  return withStateLock(deps, layout, async (held) => {
    const survey = await surveyRepair(deps, layout);
    if (!survey.ok) return survey;
    const { changed, head, other } = survey.value;
    const paths = changed.map(({ path }) => path);
    const ready = await requireStateRepoReady(deps, layout.stateDir, [...new Set([...FIXED, ...paths])], 'the repair', commandLines.stateRepairUndo,
      { allowDirty: paths, allowStaged: [...paths, ...other] });
    if (!ready.ok) return ready;
    if (ready.value.head !== head) return failure('The last state commit changed before the repair.');
    for (const path of REQUIRED) {
      if (!ready.value.oldEntries.has(path)) return failure(`the last commit does not hold ${path}`);
    }
    for (const { path, head: entry } of changed) {
      if (entry !== null && indexOverlap(survey.value.index, path)) return badFile(path, 'another staged path occupies this name');
    }
    const texts = await loadRepairTexts(deps, layout, changed);
    if (!texts.ok) return texts;
    const answers = await checkAnswers(deps, layout, node, survey.value, texts.value, true);
    if (!answers.ok) return answers;
    const copies: string[] = [];
    const done = await copyAndSave(deps, layout, texts.value, ready.value, copies, held);
    const result = await finishUndo(deps, layout, survey.value, copies, done, answers.value);
    if (copiedAndRestored(result) && (await held()).ok) {
      const plain = await requireNoLinks(deps, layout.home, [layout.backupsDir]);
      if (plain.ok) for (const warning of await pruneKeptTexts(deps, layout.home, copies)) deps.warn(warning);
    }
    return ok(result);
  }, commandLines.stateRepairUndo);
};

const copiedAndRestored = (result: RepairUndo): boolean => result.copies.length > 0 && result.left.length === 0 && result.problem === null;
