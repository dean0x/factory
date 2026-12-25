import { join } from 'node:path';
import { failure, safetyRefusal, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import type { BoardConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { inFactorySession } from '../core/factory-session.js';
import { decisionIdsOf, decisionPlaceOf, readDecisionProof, readDecisionStore, readScopedDecisions, type DecisionPlace, type DecisionWrite } from '../core/owner-record.js';
import { err, ok, type Err, type Result } from '../core/result.js';
import { LINK_REMEDY, maxPathParts, requireNoLinks } from '../core/root-paths.js';
import { allOn, guardValuesFor, isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import {
  commandLines,
  commands,
  commandText,
  decisionKeys,
  dirs,
  env,
  epicLimits,
  files,
  flags,
  flagText,
  guardIds,
  hostedBoardLine,
  itemWords,
  maxEchoChars,
  maxDocBytes,
  maxFileBytes,
  places,
  program,
  requestWords,
  roles,
  values,
  type CommandName,
  type CommandText,
} from '../names.js';
import type { RecipeBoard } from '../recipes/entry.js';
import { hasOwnerPrefixInText } from '../safety/owner-prefix.js';
import { checkFileTokens } from '../safety/secrets.js';
import { addEpicIn, checkEpicInput, epicOf, findEpic, listEpicsIn, removeEpicIn, updateEpicIn } from './epics.js';
import { shown, visibleLineIssue } from './text.js';
import { commitBoardChange, readBoardFiles, type BoardCommitError, type BoardTexts } from '../state/board-commit.js';
import { requireGuardOn } from '../state/guard.js';
import { stateRel, type Layout } from '../state/layout.js';
import type {
  BoardItem,
  BoardTrack,
  ChangesRead,
  DecisionRecordCall,
  DecisionRequestRead,
  DocLinked,
  EpicInput,
  ItemMoved,
  ItemNote,
  ItemNoted,
  ItemRanked,
  ItemUnassigned,
  LocalBoard,
  QueueRowSet,
  RecordApproval,
  RequestSettlement,
} from './contract.js';
import {
  addNewRemedy, approvalProof, approvalVerdict, decideLogRow, linkedApprovalsOf, proofOf, recheckRequest, requestStateOf,
  requireLogRoom, requireOpen, strictRequestOf, type ApprovalCheck, type RequestState,
} from './decide.js';
import { buildDecisionRecord, decisionRecordPath } from './decision-record.js';
import { checkDocEntryTokens, type LinkEntry } from './doc-entry.js';
import { DOC_FOLDER_REMEDY, docFolderLinkRemedy, docFolderOf, docLinkLine, factoryDocExists, type DocCommand } from './doc-folders.js';

import {
  addItemIn,
  addTrackIn,
  askIn,
  changeItemIn,
  checkClose,
  checkDecision,
  checkItemId,
  checkLogEntry,
  checkMessageLine,
  checkMove,
  checkNewItem,
  checkNewTrack,
  checkNoteText,
  checkPatch,
  checkQueueRow,
  checkRankPlace,
  checkRecorded,
  checkTrackName,
  checkRequestId,
  checkRequestClose,
  checkRequestPatch,
  checkRequestPlace,
  checkSettlement,
  checkWorkerField,
  closeItemIn,
  closeRequestIn,
  docEntryOf,
  hasItemMove,
  hasMovePin,
  itemAt,
  linkDocIn,
  linkRequestDocIn,
  logDecisionIn,
  moveItemIn,
  noteItemIn,
  rankItemIn,
  rankRequestIn,
  recordCheckedIn,
  recordMessage,
  removeRequestDocIn,
  requireTrack,
  removeRowIn,
  removeTrackIn,
  updateTrackIn,
  setRowIn,
  settleRequestIn,
  unassignIn,
  updateRequestIn,
  type BoardSetup,
  type Edit,
} from './edit.js';
import { checkRequestFields, itemTarget, parentFieldOf, parentIdOf, requestTarget, rowTarget, textFieldNames } from './fields.js';
import { isReservedFreeForm } from './free-request.js';
import { parseBoard, parseDecisionLog, parseWaiting, readBoard, readWaiting, type BoardDoc, type DecisionLogDoc, type WaitingDoc } from './files.js';
import { boardJsonText } from './json.js';
import { queueRowsOf } from './queue.js';
import { hasNoInformationOptions, requestsOf, type RequestLinkRules } from './requests.js';
import { checkResultPatch } from './item-data.js';
import { trackTaskWindows } from './task-windows.js';

/**
 * The local board connector (design 4.10): the board is the files of the state folder. Every write is one `commitBoardChange` call:
 * the callback reads the files that the helper gives it, builds the new text and returns it, so the helper checks the guard, the size
 * and the item ids, writes the files and makes one state commit. A read takes no lock.
 *
 * The local board has the operations of the contract and more: the list and the close of the requests, the list and the write of the
 * queue, the decision log, the record of a passed check and the removal of a worker from an item. A hosted board maps them to the provider
 * (FAC-M3), so they are not in the contract suite.
 *
 * A hosted tracker kind (`github`, `jira` or `linear`) keeps the truth of the board at the provider. factory still keeps the local
 * files, and they are the source for the views (design 4.10). This version has no provider, so every write of a hosted kind stops with a security stop (exit 4) before the input check and
 * before the lock: it makes no commit and changes no file. While the guard of board edits is off, the write goes to the local files, as
 * for the kind `local`: no write reaches a provider. A read of a hosted kind reads the local files, as the kind `local` does.
 */

export interface LocalBoardOptions {
  /** The key of the queue in `board.json`: `queueKeyOf` of the recipe. */
  readonly queueKey: string;
  /** The board rules of the recipe. */
  readonly recipe: RecipeBoard;
  /** The `board` block of the config, or undefined when the setup has none. */
  readonly config: BoardConfig | undefined;
  /** The command that a stop tells the person to run again. */
  readonly command: CommandName;
  /** The tracker kind of the setup: `tracker.kind` of the config. Every kind but `local` refuses each write. */
  readonly tracker: string;
  /** The id of the node: `core.node.id` of the config. The owner decision file keeps the node id of each answer. */
  readonly node: string;
  readonly requestLinkRules?: RequestLinkRules | undefined;
  readonly docFolders?: Readonly<Record<string, string>> | undefined;
  readonly projects?: readonly string[];
  readonly owner?: { readonly prefix: string; readonly display: string };

  readonly afterTaskCommit?: (() => Promise<void>) | undefined;
}

const commitMessages = {
  addItem: 'chore: add an item to the board',
  updateItem: (id: string): string => `chore: change item ${id}`,
  moveItem: (id: string): string => `chore: move item ${id}`,
  relayMove: (id: string): string => `chore: move item ${id} (reported ${roles.owner} move, relayed; not proven)`,
  rankItem: (id: string): string => `chore: rank item ${id}`,
  noteItem: (id: string, text: string): string => `chore: note item ${id}: ${text}`,
  closeItem: (id: string, reason?: string): string => `chore: close item ${id}${reason === undefined ? '' : `: ${reason}`}`,
  linkDoc: (id: string): string => `chore: link a doc to item ${id}`,
  addTrack: (id: string): string => `chore: add track ${id}`,
  unassignItem: (id: string): string => `chore: take the ${roles.worker} off item ${id}`,
  askDecision: 'chore: add a decision to the board',
  linkRequestDoc: (id: string): string => `chore: link a file to ${requestWords.request} ${id}`,
  removeRequestDoc: (id: string): string => `chore: remove a doc from ${requestWords.request} ${id}`,
  updateRequest: (id: string): string => `chore: change ${requestWords.request} ${id}`,
  rankRequest: (id: string): string => `chore: rank ${requestWords.request} ${id}`,
  logDecision: 'chore: log a decision',
  closeDecision: (id: string): string => `chore: close decision ${id}`,
  recordDecision: (id: string): string => `chore: record decision ${id}`,
  setQueueRow: 'chore: change the queue',
} as const;

const approvalFiles = [files.waiting, files.decisionLog] as const;
/** The files of a write of a decision. The board is among them, so the check of its queue key runs under the lock. */
const decisionFiles = [...approvalFiles, files.board] as const;

/** The date of a row of the decision log is the first 10 characters of an ISO time: `2030-01-02`. */
const DATE_CHARS = 10;

/**
 * The request text of a read of the owner decision file when no text of the request is known. No text of a request hashes to a stored
 * hash, so a stored record gives `mismatch`, which still gives the stored option and time.
 */
const NO_REQUEST_TEXT = '';

/** The text of one touched file, else a failure that names the file. */
const textIn = (texts: BoardTexts, file: string): CliResult<string> => {
  const text = texts.get(file);
  return text === null || text === undefined ? failure(`cannot read ${file}: the file is not there`) : ok(text);
};

/** The text of the new file, in the old form. The text is read again, so the connector never writes a file that its own read refuses. */
const newText = <T>(file: string, top: unknown, reread: (text: string) => CliResult<T>): CliResult<{ text: string; read: T }> => {
  const json = boardJsonText(top);
  if (!json.ok) return failure(`${file}: ${json.error.message}`);
  const read = reread(json.value);
  return read.ok ? ok({ text: json.value, read: read.value }) : read;
};

/** A change of the files: the new texts of the files that change, and a value for the caller. */
interface Applied<T> {
  readonly texts: BoardTexts;
  readonly value: T;
  readonly taskChanged?: boolean;
}

type TaskChange = 'task-edit' | 'worker-edit';

/** The edit of the board and the board after it, which the connector reads the result from. */
interface BoardEdited<T> {
  readonly value: T;
  readonly doc: BoardDoc;
}

/**
 * A hosted tracker kind is a security stop (exit 4) with one line, while the guard of board edits is on in `guards`. Every board write
 * starts with this check, and so does a command that makes a call to the network before its write.
 */
export const requireLocalKind = (kind: string, command: CommandName, guards: GuardValues = allOn): CliResult<void> =>
  kind === values.trackerLocal || !isGuardOn(guards, guardIds.boardEdits)
    ? ok(undefined)
    : safetyRefusal(
        hostedBoardLine(displayLine(kind, maxEchoChars)),
        `Set the tracker kind to ${values.trackerLocal} in the config, then run "${commandText(command)}" again.`,
      );

/** True while a record of an item needs its approval check: the owner-go guard is on in `guards`. */
const recordNeedsApproval = (guards: GuardValues): boolean => isGuardOn(guards, guardIds.ownerGo);

/** The errors of the file calls hold the path of the machine. A link refusal names only a path below the root, so it stays. */
const withoutMachinePath = <T>(result: CliResult<T>, path: string, command: DocCommand): CliResult<T> =>
  result.ok || result.error.kind === 'safety'
    ? result
    : failure(`cannot read ${shown(path)}`, `Make sure that you can read the file. Then run "${commandText(command)}" again.`);

/**
 * Each file link needs a plain file below the chosen root. Refuse a link on the way (exit 4) or a file over `maxDocBytes`
 * (exit 2). The root and size rules hold with every guard value.
 */
const requireDocFile = async (deps: Deps, root: string, path: string, command: DocCommand, folderName?: string): Promise<CliResult<void>> => {
  const remedy = folderName === undefined ? LINK_REMEDY : docFolderLinkRemedy(command);
  if (path.split('/').length > maxPathParts) return usageError(`the doc path has more than ${maxPathParts} parts`);
  const full = join(root, path);
  const linked = withoutMachinePath(await requireNoLinks(deps, root, [full], remedy), path, command);
  if (!linked.ok) return linked;
  const info = await deps.fs.lstatInfo(full);
  if (!info.ok) return withoutMachinePath(info, path, command);
  const shownPath = shown(path);
  const place = folderName === undefined ? `the ${places.folder}` : `doc folder ${folderName}`;
  if (info.value === null || info.value.kind !== 'file') return usageError(`${shownPath} is not a file of ${place}`);
  return info.value.size > maxDocBytes ? usageError(`${shownPath} is larger than ${maxDocBytes} bytes`) : ok(undefined);
};

/** Read only for the token check. The open refuses a link at the file and checks the cap on the handle. */
const checkDocTokens = async (
  deps: Deps, root: string, path: string, guards: GuardValues, command: DocCommand, remedy = LINK_REMEDY,
): Promise<CliResult<void>> => {
  if (!isGuardOn(guards, guardIds.secrets)) return ok(undefined);
  const full = join(root, path);
  const read = await deps.fs.openChecked(full, { uid: null, maxBytes: maxDocBytes, access: 'content' });
  if (!read.ok) return withoutMachinePath(read, path, command);
  const { value } = read;
  const shownPath = shown(path);
  if (value.state === 'link') return safetyRefusal(`${shownPath} is a link, so ${program} does not use it`, remedy);
  if (value.state === 'refused' && value.fault === 'size') return usageError(`${shownPath} is larger than ${maxDocBytes} bytes`);
  if (value.state !== 'opened' || value.text === null) return failure(`cannot read ${shownPath}`);
  const linked = withoutMachinePath(await requireNoLinks(deps, root, [full], remedy), path, command);
  if (!linked.ok) return linked;
  return checkFileTokens(value.text, guards, `Remove the token from the doc file. Then run "${commandText(command)}" again.`);
};

const checkFolderDoc = async (
  deps: Deps, factory: string, folders: Readonly<Record<string, string>>, entry: Extract<LinkEntry, { kind: 'folder' }>, guards: GuardValues,
  command: DocCommand,
): Promise<CliResult<string>> => {
  const token = checkDocEntryTokens(entry, guards, command);
  if (!token.ok) return token;
  const legacy = await factoryDocExists(deps, factory, entry.text);
  if (!legacy.ok) return legacy;
  const declared = Object.hasOwn(folders, entry.name) ? folders[entry.name] : undefined;
  if (legacy.value) {
    const reason = declared === undefined ? `the ${program} file name has the form of a doc folder link`
      : `the doc entry is not clear: it names a ${program} file and a doc folder`;
    return usageError(reason, `Rename the ${program} file. Then run "${docLinkLine(command, 'PATH')}" with the new path.`);
  }
  if (declared === undefined) return usageError(`folder ${entry.name} is not set here`);
  const folder = await docFolderOf(deps, factory, entry.name, declared);
  if (!folder.ok) return folder;
  if (folder.value.kind === 'missing') return safetyRefusal(`folder ${entry.name} is missing`, DOC_FOLDER_REMEDY);
  const { real } = folder.value;
  const file = await requireDocFile(deps, real, entry.path, command, entry.name);
  if (!file.ok) return file;
  const tokens = await checkDocTokens(deps, real, entry.path, guards, command, docFolderLinkRemedy(command));
  if (!tokens.ok) return tokens;
  // The link walk starts below the root. A new link at the root must also stop this edit.
  const after = await docFolderOf(deps, factory, entry.name, declared);
  if (!after.ok) return after;
  if (after.value.kind !== 'resolved' || after.value.real !== real) return safetyRefusal(`folder ${entry.name} changed`, DOC_FOLDER_REMEDY);
  return ok(join(real, entry.path));
};

/**
 * The one check of a new doc link, for an item and for a request. It checks the form, the place and the file, and it reads the file for
 * the token check. The value is the real file name of a folder link, for the text output only. A request takes no path part that
 * starts with a dot with any guard value, because the strict read of a request refuses one.
 */
const checkDocLink = async (
  deps: Deps, factory: string, folders: Readonly<Record<string, string>>, text: string, guards: GuardValues, command: DocCommand,
): Promise<CliResult<string | undefined>> => {
  const entry = docEntryOf(text, command === commandLines.itemDoc ? guards : allOn, command);
  if (!entry.ok) return entry;
  if (entry.value.kind === 'folder') return checkFolderDoc(deps, factory, folders, entry.value, guards, command);
  if (entry.value.kind === 'web') {
    const tokens = checkDocEntryTokens(entry.value, guards, command);
    return tokens.ok ? ok(undefined) : tokens;
  }
  const file = await requireDocFile(deps, factory, text, command);
  if (!file.ok) return file;
  const tokens = await checkDocTokens(deps, factory, text, guards, command);
  return tokens.ok ? ok(undefined) : tokens;
};

const checkItemTokens = (text: string, guards: GuardValues, again: string | undefined, reason: string): CliResult<void> => {
  const remedy = again === undefined
    ? `Run "${commandText(commands.item)} ${flagText(flags.help)}" to see the options.`
    : `Then run "${again}" again.`;
  return checkFileTokens(text, guards, `Remove the token from the text. ${remedy}`, reason);
};

const checkIssueTokens = (refs: readonly string[], guards: GuardValues, again: string): CliResult<void> => {
  for (const ref of refs) {
    const checked = checkItemTokens(ref, guards, again, itemWords.issueToken);
    if (!checked.ok) return checked;
  }
  return ok(undefined);
};

export const createLocalBoard = (deps: Deps, layout: Layout, options: LocalBoardOptions): LocalBoard => {
  const { queueKey } = options;
  const setup: BoardSetup = { recipe: options.recipe, config: options.config };

  /** The guard values of the node of this board, from the one guard read of the command. */
  const nodeGuards = (): Promise<GuardValues> => guardValuesFor(deps, layout.home);

  /**
   * The first step of every write: a hosted kind stops here, before the input check, the lock and any board file call. Only a hosted
   * kind reads the guard values.
   */
  const requireLocalTracker = async (): Promise<CliResult<void>> =>
    requireLocalKind(options.tracker, options.command, options.tracker === values.trackerLocal ? allOn : await nodeGuards());

  /**
   * One `commitBoardChange` call. The value of the change reaches the caller through the closure, because the helper gives back only
   * whether it committed. The error keeps the typed outcome of the helper, and a `beforeWrite` step runs after every check and before
   * the first file write.
   */
  const commit = async <T>(
    touched: readonly string[],
    message: string,
    apply: (texts: BoardTexts) => CliResult<Applied<T>> | Promise<CliResult<Applied<T>>>,
    beforeWrite?: (updates: BoardTexts) => Promise<CliResult<void>>,
    command: CommandText = options.command,
  ): Promise<Result<T, BoardCommitError>> => {
    const outcome: { current: Applied<T> | undefined } = { current: undefined };
    const done = await commitBoardChange(deps, layout, {
      touched,
      command,
      message,
      change: async (texts) => {
        const applied = await apply(texts);
        if (!applied.ok) return applied;
        outcome.current = applied.value;
        return ok(applied.value.texts);
      },
      ...(beforeWrite === undefined ? {} : { beforeWrite }),
    });
    if (!done.ok) return done;
    if (outcome.current === undefined) return failure('the board change did not run');
    if (done.value.committed && outcome.current.taskChanged === true) await options.afterTaskCommit?.();
    return ok(outcome.current.value);
  };

  /** The change of `board.json`: read it, edit it, and give the new text. An edit with no top object leaves the text as it is. */
  const boardChange =
    <T>(edit: (doc: BoardDoc) => CliResult<Edit<T>>, taskChange?: TaskChange) =>
    async (texts: BoardTexts): Promise<CliResult<Applied<BoardEdited<T>>>> => {
      const text = textIn(texts, files.board);
      if (!text.ok) return text;
      const doc = parseBoard(text.value, queueKey);
      if (!doc.ok) return doc;
      const edited = edit(doc.value);
      if (!edited.ok) return edited;
      if (edited.value.top === null) {
        return ok({ texts: new Map([[files.board, text.value]]), value: { value: edited.value.value, doc: doc.value } });
      }
      const written = newText(files.board, edited.value.top, (json) => parseBoard(json, queueKey));
      if (!written.ok) return written;
      const config = setup.config;
      const tracked = config?.worker_field === undefined
        ? ok(written.value.read.top)
        : await trackTaskWindows(deps, layout.home, config, doc.value, written.value.read);
      if (!tracked.ok) return tracked;
      const final = tracked.value === written.value.read.top ? written : newText(files.board, tracked.value, (json) => parseBoard(json, queueKey));
      if (!final.ok) return final;
      const taskChanged = taskChange === 'task-edit' || (taskChange === 'worker-edit' && tracked.value !== written.value.read.top);
      return ok({ texts: new Map([[files.board, final.value.text]]), value: { value: edited.value.value, doc: final.value.read }, taskChanged });
    };

  /** A write of `board.json`: commit, and find the result in the board after the edit. */
  const boardWrite = async <T, R>(spec: {
    readonly message: string;
    readonly edit: (doc: BoardDoc) => CliResult<Edit<T>>;
    readonly resultOf: (doc: BoardDoc, value: T) => CliResult<R>;
    readonly taskChange?: TaskChange | undefined;
  }): Promise<CliResult<R>> => {
    const done = await commit([files.board], spec.message, boardChange(spec.edit, spec.taskChange));
    return done.ok ? spec.resultOf(done.value.doc, done.value.value) : done;
  };

  const approvalDocsOf = (texts: BoardTexts): CliResult<{ readonly waiting: WaitingDoc; readonly log: DecisionLogDoc }> => {
    const waitingText = textIn(texts, files.waiting);
    if (!waitingText.ok) return waitingText;
    const waiting = parseWaiting(waitingText.value);
    if (!waiting.ok) return waiting;
    const logText = textIn(texts, files.decisionLog);
    if (!logText.ok) return logText;
    const log = parseDecisionLog(logText.value);
    return log.ok ? ok({ waiting: waiting.value, log: log.value }) : log;
  };

  /** A decision write checks the board as well as the waiting file and the log. */
  const decisionDocsOf = (texts: BoardTexts): ReturnType<typeof approvalDocsOf> => {
    const board = textIn(texts, files.board);
    if (!board.ok) return board;
    const checkedBoard = parseBoard(board.value, queueKey);
    return checkedBoard.ok ? approvalDocsOf(texts) : checkedBoard;
  };

  const approvalPlaceOf = async (approval: RecordApproval): Promise<CliResult<DecisionPlace | null>> =>
    approval.mode === roles.owner ? decisionPlaceOf(deps, layout.home, options.node) : ok(null);

  const approvalCheckOf = async (
    texts: BoardTexts, id: string, approval: RecordApproval, place: DecisionPlace | null, ref: string, head: string | null,
  ): Promise<CliResult<ApprovalCheck>> => {
    const docs = approvalDocsOf(texts);
    if (!docs.ok) {
      return failure(
        `cannot check approval: check ${files.waiting} and ${files.decisionLog}`,
        `Run "${commandText(commands.doctor)}" to check the board files.`,
      );
    }
    const rules = options.requestLinkRules;
    const linked = linkedApprovalsOf(docs.value.waiting, docs.value.log, id, approval.point, rules);
    let stored: ApprovalCheck['stored'] = ok([]);
    if (approval.mode === roles.owner && linked.settled.ok && linked.settled.value.length > 0) {
      stored = place === null || place.path === null
        ? err(`the ${roles.owner} store has no path`)
        : await readScopedDecisions(deps, place);
    }
    return ok({ docs: docs.value, linked, stored, rules, mode: approval.mode, ref, head });
  };

  /** The record check follows the owner-go guard. The proof read does not use this check. */
  const approvalOf = async (
    texts: BoardTexts, id: string, approval: RecordApproval, place: DecisionPlace | null, ref: string, head: string | null,
  ): Promise<CliResult<void>> => {
    if (!recordNeedsApproval(await nodeGuards())) return ok(undefined);
    const check = await approvalCheckOf(texts, id, approval, place, ref, head);
    return check.ok ? approvalVerdict(check.value) : check;
  };

  const noPlace = (): Err<CliError> =>
    failure(
      `there is no place for the ${roles.owner} store: no variable names a state folder`,
      `Set ${env.stateHome} or ${env.userHome}, then run "${commandText(options.command)}" again.`,
    );

  /**
   * The D-n of the owner decision file for this node id and this real root. One read of at most 1 MiB, with no lock of the decision
   * file, so it runs under the state lock. A file that cannot be read is exit 1 and names the file and the reason.
   */
  const storedIdsOf = async (place: DecisionPlace): Promise<CliResult<readonly string[]>> => {
    const ids = await decisionIdsOf(deps, place);
    return ids.ok ? ids : failure(ids.error);
  };

  /**
   * The shared owner check of each change of an open request. It runs under the lock. An owner record covers one text of the request, so
   * a change would take the answer away. A store with no place gives an empty id list, so it stops here and not as "no answer".
   */
  const requireNoAnswer = async (place: DecisionPlace, id: string): Promise<CliResult<void>> => {
    if (place.path === null) return noPlace();
    const stored = await storedIdsOf(place);
    if (!stored.ok) return stored;
    return stored.value.includes(id)
      ? usageError(`${requestWords.request} ${shown(id)} was answered by the ${roles.owner}, so it cannot change`)
      : ok(undefined);
  };

  /** The new text of the waiting file after an edit, or no text for an edit that changes nothing. */
  const waitingChange = <T>(edited: CliResult<Edit<T>>): CliResult<Applied<T>> => {
    if (!edited.ok) return edited;
    if (edited.value.top === null) return ok({ texts: new Map(), value: edited.value.value });
    const written = newText(files.waiting, edited.value.top, parseWaiting);
    return written.ok ? ok({ texts: new Map([[files.waiting, written.value.text]]), value: edited.value.value }) : written;
  };

  /** One change of the text of an open request, in one commit. */
  const changeRequest = async <T>(id: string, message: string, edit: (waiting: WaitingDoc) => CliResult<Edit<T>>): Promise<CliResult<T>> => {
    const place = await decisionPlaceOf(deps, layout.home, options.node);
    if (!place.ok) return place;
    return commit<T>(decisionFiles, message, async (texts) => {
      const read = decisionDocsOf(texts);
      if (!read.ok) return read;
      const open = await requireNoAnswer(place.value, id);
      if (!open.ok) return open;
      return waitingChange(edit(read.value.waiting));
    });
  };

  /** A close of a request that has a record in the owner decision file. The close could remove the board copy path of the answer. */
  const answeredCannotClose = (id: string): Err<CliError> =>
    failure(
      `${requestWords.request} ${shown(id)} was answered by the ${roles.owner}, so ${program} does not close it`,
      `To finish the board copy of the answer, run "${commandText(commands.decide)} ${id} <option>" again with the same option.`,
    );

  /** The refusal of a state that decide does not accept. The state is not open, so `requireOpen` gives the error. */
  const refused = (state: RequestState, id: string): Err<CliError> => {
    const open = requireOpen(state, id);
    return open.ok ? failure(`${requestWords.request} ${shown(id)} is not open`) : open;
  };

  /** A number that the waiting file and the log do not hold. The owner decision file can hold it (exit 1). Else it is unknown (exit 2). */
  const unknownRequest = async (place: DecisionPlace, state: RequestState, id: string): Promise<Err<CliError>> => {
    if (place.path === null) return refused(state, id);
    const proof = await readDecisionProof(deps, place, id, NO_REQUEST_TEXT);
    if (proof.kind === 'error') return failure(proof.message);
    if (proof.kind === 'none') return refused(state, id);
    return failure(
      `${files.waiting} has no ${requestWords.request} ${shown(id)}, but the ${roles.owner} decision file holds an answer from ${shown(proof.at)}`,
      addNewRemedy,
    );
  };

  /**
   * A row of the log with a `by` key. The row is a display copy. Only the record in the owner decision file for the request text of
   * the row proves the answer, and a record never lets the number start again, so this is always exit 1.
   */
  const answeredRequest = async (place: DecisionPlace, id: string, requestText: string | null): Promise<Err<CliError>> => {
    const proof = await readDecisionProof(deps, place, id, requestText ?? NO_REQUEST_TEXT);
    if (proof.kind === 'error') return failure(proof.message);
    if (proof.kind === 'record') {
      return failure(
        `${requestWords.request} ${shown(id)} was answered by the ${roles.owner} on ${shown(proof.at.slice(0, DATE_CHARS))}`,
        addNewRemedy,
      );
    }
    return failure(
      `${files.decisionLog}: the row of ${requestWords.request} ${shown(id)} has no ${roles.owner} record, so it is not an ${roles.owner} answer`,
      addNewRemedy,
    );
  };

  /** An open request: the strict read, and the record that the owner decision file holds for its canonical text. */
  const openRequest = async (waiting: WaitingDoc, id: string): Promise<CliResult<DecisionRequestRead>> => {
    const request = strictRequestOf(waiting, id);
    if (!request.ok) return request;
    if (hasNoInformationOptions(request.value.kind, request.value.options)) {
      return usageError(`${requestWords.request} ${id} has nothing to decide`);
    }
    const place = await decisionPlaceOf(deps, layout.home, options.node);
    if (!place.ok) return place;
    if (place.value.path === null) return noPlace();
    const proof = await readDecisionProof(deps, place.value, id, request.value.canonical);
    return proof.kind === 'error' ? failure(proof.message) : ok({ request: request.value, stored: proof, place: place.value });
  };

  /** The folder must be a folder and not a link, as `lstat` sees it. A link is a security stop (exit 4). */
  const requireFolder = async (path: string, what: string): Promise<CliResult<void>> => {
    const kind = await deps.fs.lstat(path);
    if (!kind.ok) return kind;
    if (kind.value === 'link') return safetyRefusal(`${what} is a link, so ${program} does not use it`, LINK_REMEDY);
    return kind.value === 'dir' ? ok(undefined) : failure(`${what} is not a folder`);
  };

  /**
   * Make the folder of the profile records. It runs under the state lock, after every check and before the owner record is written.
   * It looks at the state folder and at the profile folder, makes the one folder `decisions` (its parent is there), and looks at the
   * new folder again, because a path can change after a check.
   */
  const prepareDecisionsFolder = async (): Promise<CliResult<void>> => {
    const state = await requireFolder(layout.stateDir, dirs.state);
    if (!state.ok) return state;
    const profile = await requireFolder(join(layout.stateDir, dirs.profile), dirs.profile);
    if (!profile.ok) return profile;
    const folder = join(layout.stateDir, stateRel.profileDecisions);
    const made = await deps.fs.mkdir(folder);
    if (!made.ok) return made;
    return requireFolder(folder, stateRel.profileDecisions);
  };

  /** The new text of `log.md` must fit in the cap of a file. The remedy is to move old lines out. */
  const requireProfileLogRoom = (text: string): CliResult<void> =>
    Buffer.byteLength(text, 'utf8') > maxFileBytes
      ? failure(
          `${stateRel.profileLog} would be larger than the cap of ${maxFileBytes} bytes`,
          `Move old lines from ${stateRel.profileLog} to another file, commit it, then run "${commandText(options.command)}" again.`,
        )
      : ok(undefined);

  /**
   * The change of an owner answer, under the state lock. It asks nothing and makes no folder. The request is read again and its hash
   * must be the hash that the owner saw. The new texts are the waiting file without the
   * request, the log with the row, the profile record and `log.md`. The value is the path of the profile record.
   */
  const answerChange = (texts: BoardTexts, input: DecisionRecordCall, recordPath: string): CliResult<Applied<string>> => {
    const read = decisionDocsOf(texts);
    if (!read.ok) return read;
    const { id, hash } = input.request;
    const request = recheckRequest(read.value.waiting, read.value.log, id, hash);
    if (!request.ok) return request;
    if ((texts.get(recordPath) ?? null) !== null) {
      return failure(
        `${recordPath} has text already. ${program} does not write over a file`,
        `Rename that file, then run "${commandText(options.command)}" again.`,
      );
    }
    const row = decideLogRow(request.value, input.option, input.at.slice(0, DATE_CHARS));
    if (!row.ok) return row;
    const settled = settleRequestIn(read.value.waiting, read.value.log, id, row.value);
    const waiting = newText(files.waiting, settled.waiting, parseWaiting);
    if (!waiting.ok) return waiting;
    const log = newText(files.decisionLog, settled.log, parseDecisionLog);
    if (!log.ok) return log;
    const room = requireLogRoom(log.value.text);
    if (!room.ok) return room;
    const built = buildDecisionRecord({
      node: options.node,
      request: request.value,
      option: input.option,
      at: input.at,
      note: input.note,
      log: texts.get(stateRel.profileLog) ?? null,
    });
    if (!built.ok) return built;
    const profileRoom = requireProfileLogRoom(built.value.log);
    if (!profileRoom.ok) return profileRoom;
    return ok({
      texts: new Map([
        [files.waiting, waiting.value.text],
        [files.decisionLog, log.value.text],
        [built.value.path, built.value.text],
        [stateRel.profileLog, built.value.log],
      ]),
      value: built.value.path,
    });
  };

  /** The owner record stays after a failed save. Only a full undo asks for the same command. */
  const afterStoreWrite = (error: BoardCommitError, warning: string | null): CliError => {
    const saved = `The answer is saved in the ${roles.owner} store.`;
    const again = error.commitOutcome === 'restored' ? 'The next run finishes the board copy.' : null;
    return { ...error, hint: [error.hint, saved, again, warning].filter(Boolean).join(' ') };
  };

  const itemIn = (doc: BoardDoc, id: string): CliResult<BoardItem> => {
    const item = doc.items.find((candidate) => candidate.id === id);
    return item === undefined ? failure(`${files.board}: the item ${id} is not on the board after the write`) : ok(item);
  };

  /** A write that gives back one item. */
  const itemWrite = (
    message: string, edit: (doc: BoardDoc) => CliResult<Edit<string>>, taskChange: TaskChange,
  ): Promise<CliResult<BoardItem>> => boardWrite({ message, edit, resultOf: itemIn, taskChange });

  const checkedNoteText = async (what: string, text: string, again: string): Promise<CliResult<string>> => {
    const checked = checkNoteText(what, text);
    if (!checked.ok) return checked;
    const tokens = checkItemTokens(checked.value, await nodeGuards(), again, itemWords.noteToken);
    return tokens.ok ? checked : tokens;
  };

  const checkBoardText = (what: string, text: string, guards: GuardValues, command: CommandText): CliResult<void> => {
    const issue = visibleLineIssue(text);
    if (issue !== null) return usageError(`the ${what} ${issue}`);
    const owner = options.owner;
    if (owner !== undefined && hasOwnerPrefixInText(text, owner.prefix, owner.display)) {
      return usageError(`the ${what} must not include the ${roles.owner} prefix`);
    }
    return checkItemTokens(text, guards, commandText(command), `the ${what} looks like a token`);
  };

  /** The token check of each new text of a relay. The command checks the owner prefix, because it knows the words of the flags. */
  const checkRelayTokens = async (settlement: RequestSettlement | undefined, title: string | undefined, command: CommandText): Promise<CliResult<void>> => {
    if (settlement?.relayed !== true) return ok(undefined);
    const texts = [
      ['relayed title', title], ['relayed decision', settlement.decision], [`text of ${flagText(flags.relayedBy)}`, settlement.relayedBy],
    ] as const;
    for (const [what, text] of texts) {
      if (text === undefined) continue;
      const safe = checkItemTokens(text, await nodeGuards(), commandText(command), `the ${what} looks like a token`);
      if (!safe.ok) return safe;
    }
    return ok(undefined);
  };

  /** The checks of new text on each given field of the kind `text`. `resolveFields` and `checkRequestFields` check the length. */
  const checkTextFields = async (
    target: Parameters<typeof textFieldNames>[1], given: readonly (readonly [string, unknown])[], command: CommandText,
  ): Promise<CliResult<void>> => {
    const names = textFieldNames(setup.config, target);
    for (const [name, text] of given) {
      if (!names.includes(name) || typeof text !== 'string') continue;
      const safe = checkBoardText(`text of the field ${name}`, text, await nodeGuards(), command);
      if (!safe.ok) return safe;
    }
    return ok(undefined);
  };

  const checkParentText = async (
    input: { readonly parent?: string | undefined; readonly fields?: Readonly<Record<string, unknown>> }, command: CommandText,
  ) => {
    const field = parentIdOf(setup.config, input.fields);
    for (const text of [input.parent, field]) {
      if (text === undefined) continue;
      const checked = checkBoardText('parent ID', text, await nodeGuards(), command);
      if (!checked.ok) return checked;
    }
    return ok(undefined);
  };

  const checkedEpic = async (input: EpicInput, command: CommandText) => {
    const guards = await nodeGuards();
    for (const [what, text] of [['epic title', input.title], ['epic project', input.project], ['epic priority', input.priority]] as const) {
      if (text === undefined) continue;
      const safe = checkBoardText(what, text, guards, command);
      if (!safe.ok) return safe;
    }
    return checkEpicInput(input, options.projects ?? []);
  };

  return {
    kind: options.tracker,

    async addEpic(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const { fromLabel, project, priority } = input;
      if (input.title === undefined && fromLabel !== undefined && fromLabel.length > epicLimits.maxTitleChars) {
        return usageError(`the label is longer than ${epicLimits.maxTitleChars} characters; use ${flagText(flags.title)} TEXT`);
      }
      const labelIssue = input.title === undefined && fromLabel !== undefined ? visibleLineIssue(fromLabel) : null;
      if (labelIssue !== null) return usageError(`the label ${labelIssue}; use ${flagText(flags.title)} TEXT`);
      const title = input.title ?? fromLabel;
      if (title === undefined) return usageError(`epic add needs ${flagText(flags.title)} TEXT`);
      const patch = await checkedEpic(
        { title, ...(project === undefined ? {} : { project }), ...(priority === undefined ? {} : { priority }) },
        commandLines.epicAdd,
      );
      if (!patch.ok) return patch;
      return boardWrite({
        message: 'chore: add an epic',
        edit: (doc) => addEpicIn(doc, { ...patch.value, title }, fromLabel),
        resultOf: (_doc, added) => ok(added),
      });
    },

    async updateEpic(id, input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      if (input.title === undefined && input.project === undefined && input.priority === undefined) return usageError('epic update needs a title, project or priority');
      const patch = await checkedEpic(input, commandLines.epicUpdate);
      if (!patch.ok) return patch;
      return boardWrite({
        message: 'chore: update an epic',
        edit: (doc) => {
          const edit = updateEpicIn(doc, id, patch.value);
          return edit.ok ? ok({ top: edit.value.top, value: { epic: edit.value.value, changed: edit.value.top !== null } }) : edit;
        },
        resultOf: (_doc, result) => ok(result),
      });
    },

    async removeEpic(id) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      return boardWrite({
        message: 'chore: remove an epic',
        edit: (doc) => removeEpicIn(doc, id),
        resultOf: (doc, removed) => ok({ id: removed, freeText: doc.epics.length === 0 }),
      });
    },

    async listEpics() {
      const doc = await readBoard(deps, layout, queueKey);
      return doc.ok ? ok(listEpicsIn(doc.value)) : doc;
    },

    async addItem(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const parent = await checkParentText(input, commandLines.itemAdd);
      if (!parent.ok) return parent;
      for (const [what, text] of [['item ID', input.id], [flags.state, input.state]] as const) {
        if (text === undefined) continue;
        const safe = checkBoardText(what, text, await nodeGuards(), commandLines.itemAdd);
        if (!safe.ok) return safe;
      }
      const own = await checkTextFields(itemTarget, Object.entries(input.fields ?? {}), commandLines.itemAdd);
      if (!own.ok) return own;
      const checked = checkNewItem(setup, input);
      if (!checked.ok) return checked;
      if (checked.value.issues.add.length > 0) {
        const again = `${commandText(commandLines.itemAdd)} ${flagText(flags.title)} TEXT ${flagText(flags.issue)} REF`;
        const safe = checkIssueTokens(checked.value.issues.add, await nodeGuards(), again);
        if (!safe.ok) return safe;
      }
      return itemWrite(commitMessages.addItem, (doc) => addItemIn(doc, checked.value, deps.now().toISOString()), 'task-edit');
    },

    async updateItem(id, patch) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const parent = await checkParentText(patch, commandLines.itemUpdate);
      if (!parent.ok) return parent;
      const own = await checkTextFields(itemTarget, Object.entries(patch.fields ?? {}), commandLines.itemUpdate);
      if (!own.ok) return own;
      const guards = await nodeGuards();
      const changes = checkPatch(setup, id, patch, (what, text) => checkBoardText(what, text, guards, commandLines.itemUpdate));
      if (!changes.ok) return changes;
      const update = `${commandText(commandLines.itemUpdate)} ${id}`;
      const added = checkIssueTokens(changes.value.issues.add, guards, `${update} ${flagText(flags.issue)} REF`);
      if (!added.ok) return added;
      const removed = checkIssueTokens(patch.removeIssues ?? [], guards, `${update} ${flagText(flags.removeIssue)} REF`);
      if (!removed.ok) return removed;
      const taskChange = hasItemMove(changes.value) ? 'task-edit' : 'worker-edit';
      return itemWrite(commitMessages.updateItem(id),
        (doc) => changeItemIn(doc, id, changes.value, setup, deps.now().toISOString(), guards), taskChange);
    },

    async checkApproval(id, approval, ref) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const place = await approvalPlaceOf(approval);
      if (!place.ok) return place;
      const texts = await readBoardFiles(deps, layout, approvalFiles);
      return texts.ok ? approvalOf(texts.value, id, approval, place.value, ref, null) : texts;
    },

    async proveApproval(id, point, ref, head) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const place = await decisionPlaceOf(deps, layout.home, options.node);
      if (!place.ok) return place;
      const texts = await readBoardFiles(deps, layout, approvalFiles);
      if (!texts.ok) return texts;
      const check = await approvalCheckOf(texts.value, id, { point, mode: roles.owner }, place.value, ref, head);
      return check.ok ? approvalProof(check.value) : check;
    },

    async recordChecked(id, checked, worker, approval) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const ready = checkRecorded(setup, checked);
      if (!ready.ok) return ready;
      const place = await approvalPlaceOf(approval);
      if (!place.ok) return place;
      const edit = boardChange((doc) => recordCheckedIn(doc, setup, id, checked, worker, deps.now().toISOString()), 'task-edit');
      const done = await commit(decisionFiles, recordMessage(id, checked), async (texts) => {
        const approved = await approvalOf(texts, id, approval, place.value, checked.ref, checked.head);
        return approved.ok ? edit(texts) : approved;
      });
      if (!done.ok) return done;
      const found = itemIn(done.value.doc, id);
      return found.ok ? ok({ item: found.value, changed: done.value.value }) : found;
    },

    async unassignItem(id) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const field = checkWorkerField(setup);
      if (!field.ok) return field;
      return boardWrite<string, ItemUnassigned>({
        message: commitMessages.unassignItem(id),
        taskChange: 'task-edit',
        edit: (doc) => unassignIn(doc, id, field.value),
        resultOf: (doc, worker) => {
          const found = itemIn(doc, id);
          return found.ok ? ok({ item: found.value, worker }) : found;
        },
      });
    },

    async moveItem(id, move) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const pinned = hasMovePin(move);
      if (pinned && inFactorySession(deps)) {
        return safetyRefusal(
          `a ${places.session} cannot relay an ${roles.owner} move`,
          `Stop here for plan review. Tell the ${roles.owner}. The ${roles.owner} runs "${commandText(commandLines.itemMove)}" from a shell outside a ${places.session}.`,
        );
      }
      const checked = checkMove(setup, move, await nodeGuards());
      if (!checked.ok) return checked;
      return boardWrite<ItemMoved, ItemMoved>({
        message: pinned ? commitMessages.relayMove(id) : commitMessages.moveItem(id),
        taskChange: 'task-edit',
        edit: (doc) => moveItemIn(doc, id, checked.value, deps.now().toISOString()),
        resultOf: (_doc, moved) => ok(moved),
      });
    },

    // A rank has no caller rule, as `updateItem` has none: it is not a decision, so it records no decider.
    async rankItem(id, place) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const checked = checkRankPlace(id, place);
      if (!checked.ok) return checked;
      return boardWrite<ItemRanked, ItemRanked>({
        message: commitMessages.rankItem(id),
        edit: (doc) => rankItemIn(doc, id, checked.value, setup.config?.closed),
        resultOf: (_doc, ranked) => ok(ranked),
      });
    },

    async noteItem(id, text) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const checked = await checkedNoteText(itemWords.note, text, `${commandText(commandLines.itemNote)} ${id} TEXT`);
      if (!checked.ok) return checked;
      const message = commitMessages.noteItem(id, checked.value);
      const line = checkMessageLine(message);
      if (!line.ok) return line;
      return boardWrite<ItemNote, ItemNoted>({
        message,
        edit: (doc) => noteItemIn(doc, id, { text: checked.value, at: deps.now().toISOString() }),
        resultOf: (doc, note) => {
          const item = itemIn(doc, id);
          return item.ok ? ok({ item: item.value, note }) : item;
        },
      });
    },

    async closeItem(id, reason, result) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const closed = checkClose(setup);
      if (!closed.ok) return closed;
      const close = `${commandText(commandLines.itemClose)} ${id}`;
      const note = reason === undefined ? ok(undefined) : await checkedNoteText(itemWords.reason, reason, `${close} ${flagText(flags.reason)} TEXT`);
      if (!note.ok) return note;
      const texts = result === undefined ? [] : Object.values(result).filter((text) => text !== undefined);
      const guards = texts.length === 0 ? allOn : await nodeGuards();
      if (texts.length > 0) {
        const tokens = checkItemTokens(texts.join('\n'), guards, undefined, itemWords.resultToken);
        if (!tokens.ok) return tokens;
      }
      const patch = result === undefined || texts.length === 0 ? ok(undefined) : checkResultPatch(setup.recipe, result, guards);
      if (!patch.ok) return patch;
      const message = commitMessages.closeItem(id, patch.value === undefined ? note.value : undefined);
      const line = checkMessageLine(message);
      if (!line.ok) return line;
      return itemWrite(message, (doc) => closeItemIn(doc, id, {
        closed: closed.value, reason: note.value, result: patch.value, at: deps.now().toISOString(), recipe: setup.recipe, guards,
      }), 'task-edit');
    },

    async listItems(query) {
      const doc = await readBoard(deps, layout, queueKey);
      if (!doc.ok) return doc;
      if (query.track !== undefined) {
        const track = requireTrack(doc.value, query.track);
        if (!track.ok) return track;
      }
      if (query.epic !== undefined && doc.value.epics.length > 0) {
        const epic = findEpic(doc.value, query.epic);
        if (!epic.ok) return epic;
      }
      if (query.parent !== undefined) {
        if (parentFieldOf(setup.config) === undefined) return usageError('the setup declares no parent field');
        const safe = await checkParentText(query, commandLines.itemList);
        if (!safe.ok) return safe;
        const parent = itemAt(doc.value, query.parent);
        if (!parent.ok) return parent;
      }
      const closed = options.config?.closed;
      return ok(doc.value.items.filter((item) =>
        (query.all || item.status !== closed) &&
        (query.track === undefined || item.track === query.track) &&
        (query.epic === undefined || epicOf(item) === query.epic) &&
        (query.parent === undefined || parentIdOf(setup.config, item.record) === query.parent),
      ));
    },

    async addTrack(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const checked = checkNewTrack(input);
      if (!checked.ok) return checked;
      return boardWrite({
        message: commitMessages.addTrack(checked.value.id),
        edit: (doc) => addTrackIn(doc, checked.value),
        resultOf: (doc, id): CliResult<BoardTrack> => {
          const track = doc.tracks.find((candidate) => candidate.id === id);
          return track === undefined ? failure(`${files.board}: the track ${id} is not on the board after the write`) : ok(track);
        },
      });
    },

    async updateTrack(id, name) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const safe = checkBoardText('track name', name, await nodeGuards(), commandLines.trackUpdate);
      if (!safe.ok) return safe;
      const checked = checkTrackName(name);
      if (!checked.ok) return checked;
      return boardWrite({
        message: 'chore: update a track',
        edit: (doc) => updateTrackIn(doc, id, name),
        resultOf: (_doc, updated) => ok(updated),
      });
    },

    async removeTrack(id) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      return boardWrite({
        message: 'chore: remove a track',
        edit: (doc) => removeTrackIn(doc, id, setup.config?.closed),
        resultOf: (_doc, removed) => ok(removed),
      });
    },

    async listTracks() {
      const doc = await readBoard(deps, layout, queueKey);
      return doc.ok ? ok(doc.value.tracks) : doc;
    },

    async askDecision(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const checked = checkDecision(input);
      if (!checked.ok) return checked;
      // Only dismiss opens the worker request. Its six fixed fields are not the fields that the setup declares.
      if (!isReservedFreeForm(checked.value.title, checked.value.fields)) {
        const own = checkRequestFields(setup.config, checked.value.fields);
        if (!own.ok) return own;
        const typed = (input.fields ?? []).map(({ label, text }) => [label.trim(), text] as const);
        const texts = await checkTextFields(requestTarget, typed, commandLines.requestAdd);
        if (!texts.ok) return texts;
      }
      const guards = await nodeGuards();
      for (const text of checked.value.docs) {
        const link = await checkDocLink(deps, layout.home, options.docFolders ?? {}, text, guards, commandLines.requestAdd);
        if (!link.ok) return link;
      }
      const place = await decisionPlaceOf(deps, layout.home, options.node);
      if (!place.ok) return place;
      return commit(decisionFiles, commitMessages.askDecision, async (texts) => {
        const read = decisionDocsOf(texts);
        if (!read.ok) return read;
        const stored = await storedIdsOf(place.value);
        if (!stored.ok) return stored;
        const edited = askIn(read.value.waiting, read.value.log, checked.value, stored.value, deps.now().toISOString());
        if (!edited.ok) return edited;
        const written = newText(files.waiting, edited.value.top, parseWaiting);
        if (!written.ok) return written;
        return ok({ texts: new Map([[files.waiting, written.value.text]]), value: edited.value.value });
      });
    },

    async linkRequestDoc(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkRequestId(input.id);
      if (!valid.ok) return valid;
      if (input.remove) {
        return changeRequest(input.id, commitMessages.removeRequestDoc(input.id), (waiting) =>
          removeRequestDocIn(waiting, input.id, input.path, deps.now().toISOString()));
      }
      const link = await checkDocLink(deps, layout.home, options.docFolders ?? {}, input.path, await nodeGuards(), commandLines.requestDoc);
      if (!link.ok) return link;
      return changeRequest(input.id, commitMessages.linkRequestDoc(input.id), (waiting) =>
        linkRequestDocIn(waiting, input.id, input.path, deps.now().toISOString()));
    },

    async updateRequest(id, patch) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const guards = await nodeGuards();
      const texts: readonly (readonly [string, string | undefined])[] = [
        [decisionKeys.title, patch.title],
        [decisionKeys.question, patch.question],
        ...(patch.options ?? []).flatMap(({ key, text, why }) => [['option key', key], ['option text', text], ['option reason', why]] as const),
        ...(patch.fields ?? []).flatMap(({ label, text }) => [['field label', label], ['field text', text]] as const),
      ];
      for (const [what, text] of texts) {
        if (text === undefined) continue;
        const safe = checkBoardText(what, text, guards, commandLines.requestUpdate);
        if (!safe.ok) return safe;
      }
      const checked = checkRequestPatch(patch);
      if (!checked.ok) return checked;
      return changeRequest(id, commitMessages.updateRequest(id), (waiting) =>
        updateRequestIn(waiting, id, checked.value, deps.now().toISOString(), options.requestLinkRules, setup.config));
    },

    async rankRequest(id, place) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const checked = checkRequestPlace(id, place);
      if (!checked.ok) return checked;
      return commit(decisionFiles, commitMessages.rankRequest(id), async (texts) => {
        const read = decisionDocsOf(texts);
        return read.ok ? waitingChange(rankRequestIn(read.value.waiting, id, checked.value)) : read;
      });
    },

    async logDecision(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const checked = checkLogEntry(input);
      if (!checked.ok) return checked;
      const safe = await checkRelayTokens(checked.value.settlement, checked.value.title, commandLines.requestLog);
      if (!safe.ok) return safe;
      const place = await decisionPlaceOf(deps, layout.home, options.node);
      if (!place.ok) return place;
      return commit(decisionFiles, commitMessages.logDecision, async (texts) => {
        const read = decisionDocsOf(texts);
        if (!read.ok) return read;
        const stored = await storedIdsOf(place.value);
        if (!stored.ok) return stored;
        const date = deps.now().toISOString().slice(0, DATE_CHARS);
        const edited = logDecisionIn(read.value.waiting, read.value.log, checked.value.settlement, checked.value.title, date, stored.value);
        if (!edited.ok) return edited;
        const log = newText(files.decisionLog, edited.value.top, parseDecisionLog);
        if (!log.ok) return log;
        const room = requireLogRoom(log.value.text);
        if (!room.ok) return room;
        return ok({ texts: new Map([[files.decisionLog, log.value.text]]), value: edited.value.value });
      });
    },

    async listRequests() {
      const waiting = await readWaiting(deps, layout);
      return waiting.ok ? ok(requestsOf(waiting.value)) : waiting;
    },

    async closeRequest(id, settlement, relayScope = []) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const settled = checkSettlement(settlement);
      if (!settled.ok) return settled;
      const safe = await checkRelayTokens(settled.value, undefined, commandLines.requestClose);
      if (!safe.ok) return safe;
      const place = await decisionPlaceOf(deps, layout.home, options.node);
      if (!place.ok) return place;
      return commit(decisionFiles, commitMessages.closeDecision(id), async (texts) => {
        const read = decisionDocsOf(texts);
        if (!read.ok) return read;
        const stored = await storedIdsOf(place.value);
        if (!stored.ok) return stored;
        const { waiting: currentWaiting, log: currentLog } = read.value;
        const checked = checkRequestClose(currentWaiting, currentLog, id, settled.value, relayScope, options.requestLinkRules);
        if (!checked.ok) return checked;
        if (checked.value.link !== null && checked.value.settlement?.relayed && place.value.path === null) return noPlace();
        if (stored.value.includes(id)) return answeredCannotClose(id);
        const edited = closeRequestIn(currentWaiting, currentLog, checked.value, deps.now().toISOString().slice(0, DATE_CHARS));
        const waiting = newText(files.waiting, edited.waiting, parseWaiting);
        if (!waiting.ok) return waiting;
        const log = newText(files.decisionLog, edited.log, parseDecisionLog);
        if (!log.ok) return log;
        const room = requireLogRoom(log.value.text);
        if (!room.ok) return room;
        return ok({
          texts: new Map([
            [files.waiting, waiting.value.text],
            [files.decisionLog, log.value.text],
          ]),
          value: edited.closed,
        });
      });
    },

    async listQueue() {
      const doc = await readBoard(deps, layout, queueKey);
      return doc.ok ? ok(queueRowsOf(doc.value)) : doc;
    },

    async removeQueueRow(name) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      return boardWrite({
        message: 'chore: remove a queue row',
        edit: (doc) => removeRowIn(doc, name),
        resultOf: (_doc, removed) => ok(removed),
      });
    },

    async setQueueRow(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const own = await checkTextFields(rowTarget, Object.entries(input.fields ?? {}), commandLines.queueSet);
      if (!own.ok) return own;
      const checked = checkQueueRow(setup, input);
      if (!checked.ok) return checked;
      return boardWrite<QueueRowSet, QueueRowSet>({
        message: commitMessages.setQueueRow,
        edit: (doc) => setRowIn(doc, setup, checked.value),
        resultOf: (_doc, set) => ok(set),
      });
    },

    async linkDoc(input) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkItemId(input.id);
      if (!valid.ok) return valid;
      let realPath: string | undefined;
      if (!input.remove) {
        const link = await checkDocLink(deps, layout.home, options.docFolders ?? {}, input.path, await nodeGuards(), commandLines.itemDoc);
        if (!link.ok) return link;
        realPath = link.value;
      }
      return boardWrite<boolean, DocLinked>({
        message: input.remove ? `chore: remove a doc from item ${input.id}` : commitMessages.linkDoc(input.id),
        edit: (doc) => linkDocIn(doc, input.id, input.path, input.remove),
        resultOf: (doc, changed) => {
          const item = itemIn(doc, input.id);
          return item.ok ? ok({ item: item.value, changed, ...(realPath === undefined ? {} : { realPath }) }) : item;
        },
      });
    },

    async decisionRequest(id) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const guarded = await requireGuardOn(deps, layout.stateDir);
      if (!guarded.ok) return guarded;
      const read = await readBoardFiles(deps, layout, decisionFiles);
      if (!read.ok) return read;
      const docs = decisionDocsOf(read.value);
      if (!docs.ok) return docs;
      const state = requestStateOf(docs.value.waiting, docs.value.log, id);
      if (!state.ok) return state;
      const current = state.value;
      if (current.kind === 'closed') return refused(current, id);
      if (current.kind === 'open') return openRequest(docs.value.waiting, id);
      const place = await decisionPlaceOf(deps, layout.home, options.node);
      if (!place.ok) return place;
      if (place.value.path === null && current.kind !== 'unknown') return noPlace();
      switch (current.kind) {
        case 'unknown':
          return unknownRequest(place.value, current, id);
        case 'answered':
          return answeredRequest(place.value, id, current.request);
        default: {
          const unreachable: never = current;
          return unreachable;
        }
      }
    },

    async decisionRead(id) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const guarded = await requireGuardOn(deps, layout.stateDir);
      if (!guarded.ok) return guarded;
      const place = await decisionPlaceOf(deps, layout.home, options.node);
      if (!place.ok) return place;
      const read = await readBoardFiles(deps, layout, decisionFiles);
      if (!read.ok && read.error.kind === 'safety') return read;
      const docs = read.ok ? decisionDocsOf(read.value) : read;
      const stored = await readDecisionStore(deps, place.value, id);
      return ok({ node: place.value.node, root: place.value.root, proof: proofOf(id, docs, stored, options.requestLinkRules) });
    },

    async recordDecision(input, writeProof) {
      const local = await requireLocalTracker();
      if (!local.ok) return local;
      const { request } = input;
      const path = decisionRecordPath({ id: request.id, title: request.title, at: input.at });
      if (!path.ok) return path;
      const written: { current: DecisionWrite | undefined } = { current: undefined };
      const done = await commit(
        [...decisionFiles, path.value, stateRel.profileLog],
        commitMessages.recordDecision(request.id),
        (texts) => answerChange(texts, input, path.value),
        async () => {
          const folder = await prepareDecisionsFolder();
          if (!folder.ok) return folder;
          // Lock order (M9): the state lock is held by the helper. The writer takes the store lock inside it and frees it first.
          const proof = await writeProof({ id: request.id, option: input.option, hash: request.hash, at: input.at });
          if (!proof.ok) return proof;
          written.current = proof.value;
          return ok(undefined);
        },
        `${commands.decide} ${request.id} ${input.option}`,
      );
      if (!done.ok) return written.current === undefined ? done : err(afterStoreWrite(done.error, written.current.warning));
      if (written.current === undefined) return failure(`the board change did not write the ${roles.owner} record`);
      return ok({ id: request.id, option: input.option, path: done.value, outcome: written.current.outcome, warning: written.current.warning });
    },

    async readChanges(): Promise<CliResult<ChangesRead>> {
      return ok({ events: [], cursor: null });
    },
  };
};
