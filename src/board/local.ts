import { join } from 'node:path';
import { failure, safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import type { BoardConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { LINK_REMEDY, maxPathParts, requireNoLinks } from '../core/root-paths.js';
import {
  commandLines,
  commands,
  commandText,
  decisionKeys,
  dirs,
  epicLimits,
  files,
  flags,
  flagText,
  itemWords,
  maxDocBytes,
  maxFileBytes,
  places,
  program,
  requestWords,
  roles,
  type CommandName,
  type CommandText,
} from '../names.js';
import type { RecipeBoard } from '../recipes/entry.js';
import { addEpicIn, checkEpicInput, epicOf, findEpic, listEpicsIn, removeEpicIn, updateEpicIn } from './epics.js';
import { shown, visibleLineIssue } from './text.js';
import { commitBoardChange, readBoardFiles, type BoardTexts } from '../state/board-commit.js';
import { stateRel, type Layout } from '../state/layout.js';
import type {
  BoardItem,
  BoardTrack,
  ChangesRead,
  DecisionRecordCall,
  DocLinked,
  EpicInput,
  ItemMoved,
  ItemNote,
  ItemNoted,
  ItemRanked,
  ItemRecorded,
  ItemUnassigned,
  LocalBoard,
  QueueRowSet,
} from './contract.js';
import {
  decideLogRow, decisionViewOf, recheckRequest, requestStateOf, requireLogRoom, requireOpen, strictRequestOf,
} from './decide.js';
import { buildDecisionRecord, decisionRecordPath } from './decision-record.js';
import type { LinkEntry } from './doc-entry.js';
import { DOC_FOLDER_REMEDY, docFolderLinkRemedy, docFolderOf, docLinkLine, factoryDocExists, type DocCommand } from './doc-folders.js';

import {
  addItemIn,
  addTrackIn,
  askIn,
  changeItemIn,
  checkBoardText,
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
import { parseBoard, parseDecisionLog, parseWaiting, readBoard, readWaiting, type BoardDoc, type DecisionLogDoc, type WaitingDoc } from './files.js';
import { boardJsonText } from './json.js';
import { queueRowsOf } from './queue.js';
import { hasNoInformationOptions, requestsOf, type RequestLinkRules } from './requests.js';
import { checkResultPatch } from './item-data.js';
import { trackTaskWindows } from './task-windows.js';

/**
 * The local board connector (design 4.10): the board is the files of the state folder. Every write is one `commitBoardChange` call:
 * the callback reads the files that the helper gives it, builds the new text and returns it. The helper checks the size of
 * the text, writes the files and makes one state commit. A read takes no lock.
 *
 * The local board has the operations of the contract and more: the list and the close of the requests, the list and the write of the
 * queue, the decision log, the record of a passed check and the removal of a worker from an item. They are not in the contract suite.
 *
 * The local files are the board for each tracker kind (design 4.10). This version has no provider, so no read and no write of a hosted
 * kind (`github`, `jira` or `linear`) reaches one. The doctor warns about such a kind.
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
  /** The tracker kind of the setup: `tracker.kind` of the config. */
  readonly tracker: string;
  /** The id of the node: `core.node.id` of the config. The profile record of a decision names it. */
  readonly node: string;
  readonly requestLinkRules?: RequestLinkRules | undefined;
  readonly docFolders?: Readonly<Record<string, string>> | undefined;
  readonly projects?: readonly string[];
  readonly afterTaskCommit?: (() => Promise<void>) | undefined;
}

const commitMessages = {
  addItem: 'chore: add an item to the board',
  updateItem: (id: string): string => `chore: change item ${id}`,
  moveItem: (id: string): string => `chore: move item ${id}`,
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

/** The files that tell where a request stands. */
const requestFiles = [files.waiting, files.decisionLog] as const;
/** The files of a write of a decision. The board is among them, so the check of its queue key runs under the lock. */
const decisionFiles = [...requestFiles, files.board] as const;

/** The date of a row of the decision log is the first 10 characters of an ISO time: `2030-01-02`. */
const DATE_CHARS = 10;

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

/** The errors of the file calls hold the path of the machine. A link refusal names only a path below the root, so it stays. */
const withoutMachinePath = <T>(result: CliResult<T>, path: string, command: DocCommand): CliResult<T> =>
  result.ok || result.error.kind === 'safety'
    ? result
    : failure(`cannot read ${shown(path)}`, `Make sure that you can read the file. Then run "${commandText(command)}" again.`);

/**
 * Each file link needs a plain file below the chosen root. Refuse a link on the way (exit 4) or a file over `maxDocBytes`
 * (exit 2). The check does not open the file.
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

const checkFolderDoc = async (
  deps: Deps, factory: string, folders: Readonly<Record<string, string>>, entry: Extract<LinkEntry, { kind: 'folder' }>,
  command: DocCommand,
): Promise<CliResult<string>> => {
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
  // The link walk starts below the root. A new link at the root must also stop this edit.
  const after = await docFolderOf(deps, factory, entry.name, declared);
  if (!after.ok) return after;
  if (after.value.kind !== 'resolved' || after.value.real !== real) return safetyRefusal(`folder ${entry.name} changed`, DOC_FOLDER_REMEDY);
  return ok(join(real, entry.path));
};

/**
 * The one check of a new doc link, for an item and for a request. It checks the form, the place and the file. The value is the real
 * file name of a folder link, for the text output only.
 */
const checkDocLink = async (
  deps: Deps, factory: string, folders: Readonly<Record<string, string>>, text: string, command: DocCommand,
): Promise<CliResult<string | undefined>> => {
  const entry = docEntryOf(text, command);
  if (!entry.ok) return entry;
  if (entry.value.kind === 'folder') return checkFolderDoc(deps, factory, folders, entry.value, command);
  if (entry.value.kind === 'web') return ok(undefined);
  const file = await requireDocFile(deps, factory, text, command);
  return file.ok ? ok(undefined) : file;
};

export const createLocalBoard = (deps: Deps, layout: Layout, options: LocalBoardOptions): LocalBoard => {
  const { queueKey } = options;
  const setup: BoardSetup = { recipe: options.recipe, config: options.config };

  /**
   * One `commitBoardChange` call. The value of the change reaches the caller through the closure, because the helper gives back only
   * facts about the commit. The error of the helper reaches the caller as it is. A `beforeWrite` step runs after every check and
   * before the first file write. An earlier change of the board can hold a task change, so a commit of one runs `afterTaskCommit` too.
   */
  const commit = async <T>(
    touched: readonly string[],
    message: string,
    apply: (texts: BoardTexts) => CliResult<Applied<T>> | Promise<CliResult<Applied<T>>>,
    beforeWrite?: (updates: BoardTexts) => Promise<CliResult<void>>,
    command: CommandText = options.command,
  ): Promise<CliResult<T>> => {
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
    const { committed, earlier } = done.value;
    if (committed && (outcome.current.taskChanged === true || earlier.includes(files.board))) await options.afterTaskCommit?.();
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

  const requestDocsOf = (texts: BoardTexts): CliResult<{ readonly waiting: WaitingDoc; readonly log: DecisionLogDoc }> => {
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
  const decisionDocsOf = (texts: BoardTexts): ReturnType<typeof requestDocsOf> => {
    const board = textIn(texts, files.board);
    if (!board.ok) return board;
    const checkedBoard = parseBoard(board.value, queueKey);
    return checkedBoard.ok ? requestDocsOf(texts) : checkedBoard;
  };

  /** The text of the waiting file after an edit: the new text, or the text as it is for an edit that changes nothing. */
  const waitingChange = <T>(texts: BoardTexts, edited: CliResult<Edit<T>>): CliResult<Applied<T>> => {
    if (!edited.ok) return edited;
    if (edited.value.top === null) {
      const text = textIn(texts, files.waiting);
      return text.ok ? ok({ texts: new Map([[files.waiting, text.value]]), value: edited.value.value }) : text;
    }
    const written = newText(files.waiting, edited.value.top, parseWaiting);
    return written.ok ? ok({ texts: new Map([[files.waiting, written.value.text]]), value: edited.value.value }) : written;
  };

  /** One change of the text of an open request, in one commit. */
  const changeRequest = <T>(message: string, edit: (waiting: WaitingDoc) => CliResult<Edit<T>>): Promise<CliResult<T>> =>
    commit<T>(decisionFiles, message, (texts) => {
      const read = decisionDocsOf(texts);
      return read.ok ? waitingChange(texts, edit(read.value.waiting)) : read;
    });

  /** The folder must be a folder and not a link, as `lstat` sees it. A link is a security stop (exit 4). */
  const requireFolder = async (path: string, what: string): Promise<CliResult<void>> => {
    const kind = await deps.fs.lstat(path);
    if (!kind.ok) return kind;
    if (kind.value === 'link') return safetyRefusal(`${what} is a link, so ${program} does not use it`, LINK_REMEDY);
    return kind.value === 'dir' ? ok(undefined) : failure(`${what} is not a folder`);
  };

  /**
   * Make the folder of the profile records. It runs under the state lock, after every check and before the first file write.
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
   * The change of an answer, under the state lock. It asks nothing and makes no folder. The request is read again, and it must still be
   * open with the same text. The new texts are the log with the row, the waiting file without the request, the profile record and
   * `log.md`, in the order of the writes. The log is first, so a stop between two writes leaves the request in a file. The value is
   * the path of the profile record.
   */
  const answerChange = (texts: BoardTexts, input: DecisionRecordCall, recordPath: string): CliResult<Applied<string>> => {
    const read = decisionDocsOf(texts);
    if (!read.ok) return read;
    const { id } = input.request;
    const request = recheckRequest(read.value.waiting, read.value.log, input.request);
    if (!request.ok) return request;
    if ((texts.get(recordPath) ?? null) !== null) {
      return failure(
        `${recordPath} has text already. ${program} does not write over a file`,
        `Rename that file, then run "${commandText(options.command)}" again.`,
      );
    }
    const row = decideLogRow(request.value, input);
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
      givenBy: input.givenBy,
      note: input.note,
      log: texts.get(stateRel.profileLog) ?? null,
    });
    if (!built.ok) return built;
    const profileRoom = requireProfileLogRoom(built.value.log);
    if (!profileRoom.ok) return profileRoom;
    return ok({
      texts: new Map([
        [files.decisionLog, log.value.text],
        [files.waiting, waiting.value.text],
        [built.value.path, built.value.text],
        [stateRel.profileLog, built.value.log],
      ]),
      value: built.value.path,
    });
  };

  const itemIn = (doc: BoardDoc, id: string): CliResult<BoardItem> => {
    const item = doc.items.find((candidate) => candidate.id === id);
    return item === undefined ? failure(`${files.board}: the item ${id} is not on the board after the write`) : ok(item);
  };

  /** A write that gives back one item. */
  const itemWrite = (
    message: string, edit: (doc: BoardDoc) => CliResult<Edit<string>>, taskChange: TaskChange,
  ): Promise<CliResult<BoardItem>> => boardWrite({ message, edit, resultOf: itemIn, taskChange });

  /** The checks of new text on each given field of the kind `text`. `resolveFields` and `checkRequestFields` check the length. */
  const checkTextFields = (target: Parameters<typeof textFieldNames>[1], given: readonly (readonly [string, unknown])[]): CliResult<void> => {
    const names = textFieldNames(setup.config, target);
    for (const [name, text] of given) {
      if (!names.includes(name) || typeof text !== 'string') continue;
      const safe = checkBoardText(`text of the field ${name}`, text);
      if (!safe.ok) return safe;
    }
    return ok(undefined);
  };

  const checkParentText = (
    input: { readonly parent?: string | undefined; readonly fields?: Readonly<Record<string, unknown>> },
  ): CliResult<void> => {
    const field = parentIdOf(setup.config, input.fields);
    for (const text of [input.parent, field]) {
      if (text === undefined) continue;
      const checked = checkBoardText('parent ID', text);
      if (!checked.ok) return checked;
    }
    return ok(undefined);
  };

  const checkedEpic = (input: EpicInput) => {
    for (const [what, text] of [['epic title', input.title], ['epic project', input.project], ['epic priority', input.priority]] as const) {
      if (text === undefined) continue;
      const safe = checkBoardText(what, text);
      if (!safe.ok) return safe;
    }
    return checkEpicInput(input, options.projects ?? []);
  };

  return {
    kind: options.tracker,

    async addEpic(input) {
      const { fromLabel, project, priority } = input;
      if (input.title === undefined && fromLabel !== undefined && fromLabel.length > epicLimits.maxTitleChars) {
        return usageError(`the label is longer than ${epicLimits.maxTitleChars} characters; use ${flagText(flags.title)} TEXT`);
      }
      const labelIssue = input.title === undefined && fromLabel !== undefined ? visibleLineIssue(fromLabel) : null;
      if (labelIssue !== null) return usageError(`the label ${labelIssue}; use ${flagText(flags.title)} TEXT`);
      const title = input.title ?? fromLabel;
      if (title === undefined) return usageError(`epic add needs ${flagText(flags.title)} TEXT`);
      const patch = checkedEpic({ title, ...(project === undefined ? {} : { project }), ...(priority === undefined ? {} : { priority }) });
      if (!patch.ok) return patch;
      return boardWrite({
        message: 'chore: add an epic',
        edit: (doc) => addEpicIn(doc, { ...patch.value, title }, fromLabel),
        resultOf: (_doc, added) => ok(added),
      });
    },

    async updateEpic(id, input) {
      if (input.title === undefined && input.project === undefined && input.priority === undefined) return usageError('epic update needs a title, project or priority');
      const patch = checkedEpic(input);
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
      const parent = checkParentText(input);
      if (!parent.ok) return parent;
      for (const [what, text] of [['item ID', input.id], [flags.state, input.state]] as const) {
        if (text === undefined) continue;
        const safe = checkBoardText(what, text);
        if (!safe.ok) return safe;
      }
      const own = checkTextFields(itemTarget, Object.entries(input.fields ?? {}));
      if (!own.ok) return own;
      const checked = checkNewItem(setup, input);
      if (!checked.ok) return checked;
      return itemWrite(commitMessages.addItem, (doc) => addItemIn(doc, checked.value, deps.now().toISOString()), 'task-edit');
    },

    async updateItem(id, patch) {
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const parent = checkParentText(patch);
      if (!parent.ok) return parent;
      const own = checkTextFields(itemTarget, Object.entries(patch.fields ?? {}));
      if (!own.ok) return own;
      const changes = checkPatch(setup, patch);
      if (!changes.ok) return changes;
      const taskChange = hasItemMove(changes.value) ? 'task-edit' : 'worker-edit';
      return itemWrite(commitMessages.updateItem(id),
        (doc) => changeItemIn(doc, id, changes.value, setup, deps.now().toISOString()), taskChange);
    },

    async recordChecked(id, checked, worker) {
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      return boardWrite<boolean, ItemRecorded>({
        message: recordMessage(id, checked),
        taskChange: 'task-edit',
        edit: (doc) => recordCheckedIn(doc, setup, id, checked, worker, deps.now().toISOString()),
        resultOf: (doc, changed) => {
          const found = itemIn(doc, id);
          return found.ok ? ok({ item: found.value, changed }) : found;
        },
      });
    },

    async unassignItem(id) {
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
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const checked = checkMove(setup, move);
      if (!checked.ok) return checked;
      return boardWrite<ItemMoved, ItemMoved>({
        message: commitMessages.moveItem(id),
        taskChange: 'task-edit',
        edit: (doc) => moveItemIn(doc, id, checked.value, deps.now().toISOString()),
        resultOf: (_doc, moved) => ok(moved),
      });
    },

    async rankItem(id, place) {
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
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const checked = checkNoteText(itemWords.note, text);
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
      const valid = checkItemId(id);
      if (!valid.ok) return valid;
      const closed = checkClose(setup);
      if (!closed.ok) return closed;
      const note = reason === undefined ? ok(undefined) : checkNoteText(itemWords.reason, reason);
      if (!note.ok) return note;
      const hasResult = result !== undefined && Object.values(result).some((part) => part !== undefined);
      const patch = hasResult ? checkResultPatch(result) : ok(undefined);
      if (!patch.ok) return patch;
      const message = commitMessages.closeItem(id, patch.value === undefined ? note.value : undefined);
      const line = checkMessageLine(message);
      if (!line.ok) return line;
      return itemWrite(message, (doc) => closeItemIn(doc, id, {
        closed: closed.value, reason: note.value, result: patch.value, at: deps.now().toISOString(),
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
        const safe = checkParentText(query);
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
      const safe = checkBoardText('track name', name);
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
      const checked = checkDecision(input);
      if (!checked.ok) return checked;
      const own = checkRequestFields(setup.config, checked.value.fields);
      if (!own.ok) return own;
      const typed = (input.fields ?? []).map(({ label, text }) => [label.trim(), text] as const);
      const texts = checkTextFields(requestTarget, typed);
      if (!texts.ok) return texts;
      for (const text of checked.value.docs) {
        const link = await checkDocLink(deps, layout.home, options.docFolders ?? {}, text, commandLines.requestAdd);
        if (!link.ok) return link;
      }
      return commit(decisionFiles, commitMessages.askDecision, (texts) => {
        const read = decisionDocsOf(texts);
        if (!read.ok) return read;
        const edited = askIn(read.value.waiting, read.value.log, checked.value, deps.now().toISOString());
        if (!edited.ok) return edited;
        const written = newText(files.waiting, edited.value.top, parseWaiting);
        if (!written.ok) return written;
        return ok({ texts: new Map([[files.waiting, written.value.text]]), value: edited.value.value });
      });
    },

    async linkRequestDoc(input) {
      const valid = checkRequestId(input.id);
      if (!valid.ok) return valid;
      if (input.remove) {
        return changeRequest(commitMessages.removeRequestDoc(input.id), (waiting) =>
          removeRequestDocIn(waiting, input.id, input.path, deps.now().toISOString()));
      }
      const link = await checkDocLink(deps, layout.home, options.docFolders ?? {}, input.path, commandLines.requestDoc);
      if (!link.ok) return link;
      return changeRequest(commitMessages.linkRequestDoc(input.id), (waiting) =>
        linkRequestDocIn(waiting, input.id, input.path, deps.now().toISOString()));
    },

    async updateRequest(id, patch) {
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const texts: readonly (readonly [string, string | undefined])[] = [
        [decisionKeys.title, patch.title],
        [decisionKeys.question, patch.question],
        ...(patch.options ?? []).flatMap(({ key, text, why }) => [['option key', key], ['option text', text], ['option reason', why]] as const),
        ...(patch.fields ?? []).flatMap(({ label, text }) => [['field label', label], ['field text', text]] as const),
      ];
      for (const [what, text] of texts) {
        if (text === undefined) continue;
        const safe = checkBoardText(what, text);
        if (!safe.ok) return safe;
      }
      const checked = checkRequestPatch(patch);
      if (!checked.ok) return checked;
      return changeRequest(commitMessages.updateRequest(id), (waiting) =>
        updateRequestIn(waiting, id, checked.value, deps.now().toISOString(), options.requestLinkRules, setup.config));
    },

    async rankRequest(id, place) {
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const checked = checkRequestPlace(id, place);
      if (!checked.ok) return checked;
      return commit(decisionFiles, commitMessages.rankRequest(id), (texts) => {
        const read = decisionDocsOf(texts);
        return read.ok ? waitingChange(texts, rankRequestIn(read.value.waiting, id, checked.value)) : read;
      });
    },

    async logDecision(input) {
      const checked = checkLogEntry(input);
      if (!checked.ok) return checked;
      return commit(decisionFiles, commitMessages.logDecision, (texts) => {
        const read = decisionDocsOf(texts);
        if (!read.ok) return read;
        const date = deps.now().toISOString().slice(0, DATE_CHARS);
        const edited = logDecisionIn(read.value.waiting, read.value.log, checked.value.settlement, checked.value.title, date);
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

    async closeRequest(id, settlement) {
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const settled = checkSettlement(settlement);
      if (!settled.ok) return settled;
      return commit(decisionFiles, commitMessages.closeDecision(id), (texts) => {
        const read = decisionDocsOf(texts);
        if (!read.ok) return read;
        const { waiting: currentWaiting, log: currentLog } = read.value;
        const checked = checkRequestClose(currentWaiting, currentLog, id, settled.value, options.requestLinkRules);
        if (!checked.ok) return checked;
        const edited = closeRequestIn(currentWaiting, currentLog, checked.value, deps.now().toISOString().slice(0, DATE_CHARS));
        const waiting = newText(files.waiting, edited.waiting, parseWaiting);
        if (!waiting.ok) return waiting;
        const log = newText(files.decisionLog, edited.log, parseDecisionLog);
        if (!log.ok) return log;
        const room = requireLogRoom(log.value.text);
        if (!room.ok) return room;
        // The log is first, so a stop between the two writes leaves the request in a file.
        return ok({
          texts: new Map([
            [files.decisionLog, log.value.text],
            [files.waiting, waiting.value.text],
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
      return boardWrite({
        message: 'chore: remove a queue row',
        edit: (doc) => removeRowIn(doc, name),
        resultOf: (_doc, removed) => ok(removed),
      });
    },

    async setQueueRow(input) {
      const own = checkTextFields(rowTarget, Object.entries(input.fields ?? {}));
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
      const valid = checkItemId(input.id);
      if (!valid.ok) return valid;
      let realPath: string | undefined;
      if (!input.remove) {
        const link = await checkDocLink(deps, layout.home, options.docFolders ?? {}, input.path, commandLines.itemDoc);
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
      const read = await readBoardFiles(deps, layout, decisionFiles);
      if (!read.ok) return read;
      const docs = decisionDocsOf(read.value);
      if (!docs.ok) return docs;
      const { waiting, log } = docs.value;
      const state = requestStateOf(waiting, log, id);
      if (!state.ok) return state;
      const open = requireOpen(state.value, id);
      if (!open.ok) return open;
      const request = strictRequestOf(waiting, id);
      if (!request.ok) return request;
      return hasNoInformationOptions(request.value.kind, request.value.options)
        ? usageError(
            `${requestWords.request} ${id} has nothing to decide`,
            `Run "${commandText(commandLines.requestClose)} ${id}" to close it.`,
          )
        : request;
    },

    async decisionRead(id) {
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const read = await readBoardFiles(deps, layout, requestFiles);
      if (!read.ok) return read;
      const docs = requestDocsOf(read.value);
      return docs.ok ? decisionViewOf(docs.value.waiting, docs.value.log, id, options.requestLinkRules) : docs;
    },

    async requestState(id) {
      const valid = checkRequestId(id);
      if (!valid.ok) return valid;
      const read = await readBoardFiles(deps, layout, requestFiles);
      if (!read.ok) return read;
      const docs = requestDocsOf(read.value);
      return docs.ok ? requestStateOf(docs.value.waiting, docs.value.log, id) : docs;
    },

    async recordDecision(input) {
      const { request } = input;
      const path = decisionRecordPath({ id: request.id, title: request.title, at: input.at });
      if (!path.ok) return path;
      const done = await commit(
        [...decisionFiles, path.value, stateRel.profileLog],
        commitMessages.recordDecision(request.id),
        (texts) => answerChange(texts, input, path.value),
        prepareDecisionsFolder,
        `${commands.decide} ${request.id} ${input.option}`,
      );
      return done.ok ? ok({ id: request.id, option: input.option, path: done.value }) : done;
    },

    async readChanges(): Promise<CliResult<ChangesRead>> {
      return ok({ events: [], cursor: null });
    },
  };
};
