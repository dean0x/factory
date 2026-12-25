import type { CliResult } from '../cli/errors.js';
import type { epicLimits, flags, requestDeciders, requestGroups, requestKinds } from '../names.js';
import type { ApprovalMode, CheckedRecord } from '../recipes/entry.js';
import type { ApprovalProofResult, DecideRequest, RequestProof } from './decide.js';

/**
 * The board connector contract (design 4.10). Every board connector gives these operations, and the contract suite
 * (`test/contract/board-contract.ts`) runs against each one. The `local` connector keeps the board in the files of the state folder.
 * A hosted tracker kind has no connector in this version: the local connector reads the local files for it and refuses every write.
 *
 * The shared contract holds no decision proof read or answer writer. The local connector has both operations.
 *
 * A stage and an owner field are display data and never proof. A connector keeps every stored key that it does not own.
 */

/** The value of an owner field as the contract carries it: text for a `values` or `token` field, a boolean for a `flag` field. */
export type FieldValue = string | boolean;

/** The owner fields of one item or one queue row, by field name. */
export type FieldValues = Readonly<Record<string, FieldValue>>;

/** One item of the board, as read from the file. */
export interface BoardItem {
  /** The item id, of the form `B-n`. */
  readonly id: string;
  readonly title: string;
  /** The state of the item. The setup declares the states, and the state that it names as closed closes the item. */
  readonly status: string;
  /** The id of the track of the item, or null for an item with no track. */
  readonly track: string | null;
  /** The stage as stored, or null for an item with no stage. A stored stage can be outside the stage list of the recipe. */
  readonly stage: string | null;
  /** The stored object of the item, with every key in the order of the file. */
  readonly record: Readonly<Record<string, unknown>>;
}

/** One track of the board: a line of work that groups items. */
export interface BoardTrack {
  /** Lowercase, up to 32 characters. */
  readonly id: string;
  readonly name: string;
  /** True when the track is part of the roadmap. */
  readonly roadmap: boolean;
}

export type EpicPriority = (typeof epicLimits.priorities)[number];

export interface BoardEpic {
  readonly id: string;
  readonly title: string;
  readonly project?: string;
  readonly priority?: EpicPriority;
}

export interface EpicInput {
  readonly title?: string;
  readonly project?: string;
  readonly priority?: string;
}

export type EpicAddInput = EpicInput & ({ readonly title: string; readonly fromLabel?: never } | { readonly fromLabel: string });

export interface EpicAdded {
  readonly epic: BoardEpic;
  readonly moved: number;
}

export interface EpicList {
  readonly epics: readonly BoardEpic[];
  readonly unmatchedItems: number;
}

export interface ItemAddInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly text?: string;
  readonly track?: string;
  /** One line of at most `boardTextLimits.maxEpicChars` characters. A view groups items by it. */
  readonly epic?: string;
  readonly issues?: readonly string[];
  readonly fields?: FieldValues;
  readonly parent?: string | undefined;
  readonly state?: string | undefined;
}

/** The parts of an item that `update` can change. A part that is left out stays as it is. */
export interface ItemPatch {
  readonly title?: string;
  readonly text?: string;
  readonly track?: string;
  readonly epic?: string;
  readonly issues?: readonly string[];
  readonly removeIssues?: readonly string[];
  readonly fields?: FieldValues;
  readonly parent?: string | undefined;
  readonly state?: string | undefined;
  readonly stage?: string | undefined;
  readonly clear?: readonly string[];
}

export type ItemResult = {
  readonly kind: string;
  readonly ref?: string | undefined;
  readonly version?: string | undefined;
  readonly at?: string | undefined;
  readonly text?: string | undefined;
};

export type ItemResultPatch = Partial<ItemResult>;

/** A move sets the state of an item, or its stage. A stage move can carry the exact stored stage time. */
export type ItemMove = { readonly state: string } | { readonly stage: string; readonly since?: string | undefined };

/** What a move did: the id, the old and the new value of the part that it set, and whether the board changed. */
export interface ItemMoved {
  readonly id: string;
  readonly from: string | null;
  readonly to: string;
  /** False when the item had the value already: the board stays as it is. */
  readonly changed: boolean;
}

/**
 * The new place of an item in the board order: directly after another open item of the board, or at one end of the whole list.
 * Exactly one of the two.
 */
export type ItemPlace = { readonly after: string } | { readonly edge: typeof flags.first | typeof flags.last };

/** What a rank of an item or of an open request did: the id, the place that it asked for, and whether the order changed. */
export interface ItemRanked {
  readonly id: string;
  readonly place: ItemPlace;
  /** False when the item had the place already: the board stays as it is. */
  readonly changed: boolean;
}

export interface ItemQuery {
  /** Only the items of this track. */
  readonly track?: string;
  readonly epic?: string | undefined;
  readonly parent?: string | undefined;
  /** True: the list holds the closed items too. */
  readonly all: boolean;
}

export interface TrackAddInput {
  readonly id: string;
  readonly name: string;
  readonly roadmap: boolean;
}

/** One option of a decision item. `rec` marks the option that the asker recommends. */
export interface DecisionOption {
  readonly key: string;
  readonly text: string;
  readonly rec?: boolean;
  /** The reason that the asker gives for this option. */
  readonly why?: string;
}

/** One ordered context field of a request. */
export interface RequestField {
  readonly label: string;
  readonly text: string;
}

/** A request link binds an approval point to one board item, reference and head. It grants no owner authority. */
export interface RequestLink {
  readonly point: string;
  readonly item: string;
  readonly ref: string;
  readonly head: string;
}

/** A request kind is display data, not authority. Only information can have no options. */
export type RequestKind = (typeof requestKinds)[keyof typeof requestKinds];

/**
 * A decision item for the owner: a one-line title and question, and 1 to 9 options. The connector gives it the next `D-n` and stores
 * the time of the add. The group is the urgency that the asker gives; a request with no group is in the group now.
 */
export interface DecisionAskInput {
  readonly title: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly group?: RequestGroup;
  /** The write checks this word and defaults to the decision kind. */
  readonly kind?: string;
  readonly fields?: readonly RequestField[];
  /** The checked approval link. Its four fields count against the request field limit. */
  readonly link?: RequestLink;
  /** Factory paths, folder links and web links. The request holds no file content. */
  readonly docs?: readonly string[];
}

/** A doc edit on an item or on a request: a factory path, a folder link or a web link. A remove compares the stored text as it is. */
export interface DocEditInput {
  readonly id: string;
  readonly path: string;
  readonly remove?: boolean;
}

/** What a doc edit did: the item with its docs, and whether the board changed. */
export interface DocLinked {
  readonly item: BoardItem;
  /** False when the edit changes no docs: the board stays as it is. */
  readonly changed: boolean;
  /** The resolved file name of a doc folder link. Keep it out of item JSON. */
  readonly realPath?: string;
}

/** An event on the board since a cursor, with its author. A connector with no events gives none. */
export interface BoardEvent {
  readonly at: string;
  readonly author: string;
  readonly text: string;
}

export interface ChangesRead {
  readonly events: readonly BoardEvent[];
  /** The cursor for the next read. */
  readonly cursor: string | null;
}

/**
 * One request that waits for the owner, as the waiting file shows it. The reader checks the id only, so a title that a hand edit
 * left out is null. The options are the keys of the options, in order. The open time is null for a row that holds no exact time
 * (a row from before the key, or a hand edit). A group that is missing or is no word of `requestGroups` reads as `now`.
 * A missing or unknown kind reads as `decision`. The question is text or null.
 */
export interface BoardRequest {
  readonly id: string;
  readonly title: string | null;
  readonly options: readonly string[];
  readonly openedAt: string | null;
  readonly group: RequestGroup;
  readonly kind: RequestKind;
  readonly question: string | null;
  /** The exact time of the last change, or null for a request that never changed or whose stored time has a wrong form. */
  readonly changedAt: string | null;
}

/** The new values of an open request. A part that is left out stays as it is. A list replaces the whole stored list. */
export interface RequestPatch {
  readonly title?: string;
  readonly question?: string;
  /** The write checks this word. */
  readonly kind?: string;
  readonly group?: RequestGroup;
  readonly options?: readonly DecisionOption[];
  /** The free fields only. The fields of an approval link always stay. */
  readonly fields?: readonly RequestField[];
}

/** An open request after an update. */
export interface RequestUpdated {
  readonly id: string;
  readonly title: string;
  /** The time of the last change, or null for a request that never changed. */
  readonly changedAt: string | null;
  /** False when the request held these values already: the waiting file stays as it is. */
  readonly changed: boolean;
}

/** The request that a close took off the waiting file. */
export interface RequestClosed {
  readonly id: string;
  readonly title: string | null;
  /** Who decided the request, or null for a close with no answer. */
  readonly decider: RequestDecider | null;
}

/** Who decided a request that the owner did not answer: a value of `requestDeciders`. The owner answers with `decide`. */
export type RequestDecider = (typeof requestDeciders)[keyof typeof requestDeciders];

/** The group of a request, set by the asker: a value of `requestGroups`. */
export type RequestGroup = (typeof requestGroups)[keyof typeof requestGroups];

/**
 * The decision text of a close and its decider. A relayed settlement always names the coordinator.
 * It can record an answer the owner gave to the coordinator, but it is never owner proof. `since` is the time of the request text
 * that the owner answered: the stored change time, or the open time of a request that never changed.
 * `relayedBy` names the person or session that passed on the answer. It is a name for a reader and changes no proof.
 */
export type RequestSettlement =
  | { readonly decider: RequestDecider; readonly decision: string; readonly relayed?: undefined; readonly relayedBy?: undefined; readonly since?: undefined }
  | {
      readonly decider: typeof requestDeciders.coordinator;
      readonly decision: string;
      readonly relayed: true;
      readonly relayedBy?: string;
      readonly since?: string;
    };

/** The input of `logDecision`: a one-line title, and the decision with its decider. The decider is never the owner. */
export interface DecisionLogInput {
  readonly title: string;
  readonly decider: RequestDecider;
  readonly decision: string;
}

export interface RecordApproval {
  readonly point: string;
  readonly mode: ApprovalMode;
}

/** What `recordChecked` did: the item after the write, and whether the board changed. A record that was made already changes nothing. */
export interface ItemRecorded {
  readonly item: BoardItem;
  readonly changed: boolean;
}

/** What `unassignItem` did: the item after the write, and the worker that it took off. */
export interface ItemUnassigned {
  readonly item: BoardItem;
  readonly worker: string;
}

/** One note of an item. A note grants no authority. */
export interface ItemNote {
  readonly text: string;
  readonly at: string;
}

/** The item after the write and the note that the write added. */
export interface ItemNoted {
  readonly item: BoardItem;
  readonly note: ItemNote;
}

/**
 * One row of the queue, as the board file shows it. The reader does not check the keys of a row, so a name, a note or a release group
 * that is not text reads as null, and an item list that is not a list of text reads as an empty list.
 */
export interface QueueRow {
  /** The place in the queue, counted from 1. */
  readonly position: number;
  readonly name: string | null;
  readonly items: readonly string[];
  readonly note: string | null;
  /** The release group as stored, or null for a row with no group or a group that is not text. */
  readonly releaseGroup: string | null;
  /** The stored object of the row, with every key in the order of the file. */
  readonly record: Readonly<Record<string, unknown>>;
}

/**
 * The input of a queue write. The row is found by its name, and a name that no row has makes a new row at the end. A part that is
 * left out stays as it is: the item ids replace the whole list of the row. A position moves the row to that place.
 */
export interface QueueRowInput {
  readonly name: string;
  readonly items?: readonly string[];
  readonly note?: string;
  /** One line of at most `boardTextLimits.maxReleaseGroupChars` characters. */
  readonly releaseGroup?: string;
  readonly fields?: FieldValues;
  readonly position?: number;
}

/** What a queue write did to the row. `changed` is false when the board stays as it is. */
export interface QueueRowSet {
  readonly name: string;
  readonly position: number;
  readonly items: readonly string[];
  /** The release group of the row after the write, or null for a row with none. */
  readonly releaseGroup: string | null;
  readonly created: boolean;
  readonly changed: boolean;
}

export interface BoardConnector {
  /** The tracker kind of the connector. */
  readonly kind: string;
  addItem(input: ItemAddInput): Promise<CliResult<BoardItem>>;
  updateItem(id: string, patch: ItemPatch): Promise<CliResult<BoardItem>>;
  moveItem(id: string, move: ItemMove): Promise<CliResult<ItemMoved>>;
  /**
   * Move one open item to a new place in the board order. Only that item moves: every other item keeps its order and every record
   * stays as it is. A rank is not a decision, so it records no decider.
   */
  rankItem(id: string, place: ItemPlace): Promise<CliResult<ItemRanked>>;
  /**
   * Append a note to an open or closed item.
   * With any guard value, the caller must refuse input that contains the configured owner prefix in the original, untrimmed text.
   */
  noteItem(id: string, text: string): Promise<CliResult<ItemNoted>>;
  /**
   * Set the closed state. With a reason, refuse a closed item and add the note in the same commit.
   * With any guard value, the caller must refuse the configured owner prefix in the reason and all result parts.
   * A result can also update a closed item. Parts not supplied stay as they are.
   */
  closeItem(id: string, reason?: string, result?: ItemResultPatch): Promise<CliResult<BoardItem>>;
  /** The items in board order: the order of `items` in board.json. */
  listItems(query: ItemQuery): Promise<CliResult<readonly BoardItem[]>>;
  addTrack(input: TrackAddInput): Promise<CliResult<BoardTrack>>;
  listTracks(): Promise<CliResult<readonly BoardTrack[]>>;
  /** Add a decision item. The value is its id. */
  askDecision(input: DecisionAskInput): Promise<CliResult<string>>;
  linkDoc(input: DocEditInput): Promise<CliResult<DocLinked>>;
  /** The local connector has no changes: it gives an empty list. */
  readChanges(cursor: string | null): Promise<CliResult<ChangesRead>>;
}

/**
 * What the owner decision file holds for an open request: no record, the record of this request text, or a record of another text of
 * the request (`mismatch`). A decision file that cannot be read is no value of this type: the read stops with an error.
 */
export type DecisionStored =
  | {
      readonly kind: 'record';
      readonly node: string;
      readonly root: string;
      readonly id: string;
      readonly option: string;
      readonly at: string;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'mismatch'; readonly option: string; readonly at: string };

/** The node id, the real root and the decision file of one factory folder. A null path: no variable names a state folder. */
export interface DecisionPlace {
  readonly node: string;
  readonly root: string;
  readonly path: string | null;
}

/** What the command of decide gives the writer of the owner record: the D-n, the chosen option, the request hash and the time. */
export interface DecisionInput {
  readonly id: string;
  readonly option: string;
  readonly hash: string;
  readonly at: string;
}

/** The result of the writer. `existing`: the owner decision file already holds this answer. A warning names a lock file that stays. */
export interface DecisionWrite {
  readonly outcome: 'stored' | 'existing';
  readonly warning: string | null;
}

/** An open request as `decisionRequest` reads it, before the prompt. */
export interface DecisionRequestRead {
  /** The request, read strictly, with its canonical text and its hash. */
  readonly request: DecideRequest;
  /** The record of the owner decision file for this request. Its option is the only source of a chosen option. */
  readonly stored: DecisionStored;
  /** The node id, the real root and the decision file. */
  readonly place: DecisionPlace;
}

export interface DecisionRead {
  readonly node: string;
  readonly root: string;
  readonly proof: RequestProof;
}

/** The input of `recordDecision`: the request that the owner saw, the option, the note, and the time of the answer. */
export interface DecisionRecordCall {
  /** The request as `decisionRequest` gave it. Its hash is checked again under the lock. */
  readonly request: DecideRequest;
  /** The key of the chosen option. */
  readonly option: string;
  /** The reason of the owner, checked by the caller, or null for none. */
  readonly note: string | null;
  /** The time of the answer: an ISO time in UTC, read once after the owner said yes. */
  readonly at: string;
}

/** The writer of the owner record. The command of decide gives it. The connector never names the owner decision file. */
export type DecisionProofWriter = (input: DecisionInput) => Promise<CliResult<DecisionWrite>>;

/** What `recordDecision` did. */
export interface DecisionRecorded {
  readonly id: string;
  readonly option: string;
  /** The profile record file, relative to the state folder. */
  readonly path: string;
  /** `stored`: a new record. `existing`: the owner decision file held this answer already. */
  readonly outcome: DecisionWrite['outcome'];
  /** A line for the person when the owner record is saved and a lock file stays, else null. */
  readonly warning: string | null;
}

/**
 * The local board: the contract, and the operations of the owner's board for the local files only: the requests, the queue and the
 * answer of the owner. A hosted board maps a request and a queue to the provider (FAC-M3), so these operations are not in the contract
 * suite. Each write of them, and the read of a request for the owner, refuses a hosted tracker kind first, as a write of the contract
 * does.
 */
export interface LocalBoard extends BoardConnector {
  addEpic(input: EpicAddInput): Promise<CliResult<EpicAdded>>;
  updateEpic(id: string, patch: EpicInput): Promise<CliResult<{ readonly epic: BoardEpic; readonly changed: boolean }>>;
  removeEpic(id: string): Promise<CliResult<{ readonly id: string; readonly freeText: boolean }>>;
  listEpics(): Promise<CliResult<EpicList>>;
  updateTrack(id: string, name: string): Promise<CliResult<{ readonly track: BoardTrack; readonly changed: boolean }>>;
  removeTrack(id: string): Promise<CliResult<string>>;
  removeQueueRow(name: string): Promise<CliResult<string>>;
  /** The requests of the waiting file, in file order. */
  listRequests(): Promise<CliResult<readonly BoardRequest[]>>;
  /**
   * Add or remove a doc before the owner answers. True means a change; false means no change and no commit. A new link has the checks
   * of an item doc. A remove needs no file and no folder, and it checks no limit.
   */
  linkRequestDoc(input: DocEditInput): Promise<CliResult<boolean>>;
  /**
   * Correct an open request before the owner answers. The number stays, and a real change sets the change time. A request that has a
   * record in the owner decision file is refused, and so is a decision file that has no place or can not be read. The options and the
   * kind of a linked approval request stay, and so do its link fields.
   */
  updateRequest(id: string, patch: RequestPatch): Promise<CliResult<RequestUpdated>>;
  /** Move one open request to a new place in the file order. No entry changes, so each hash and each change time stays. */
  rankRequest(id: string, place: ItemPlace): Promise<CliResult<ItemRanked>>;
  /**
   * Take a request off the waiting file and add a row for it to the decision log, in one commit. The row names no owner who answered,
   * so it is no owner answer, and the number of the request is never given again. With a settlement, the row holds the decision text
   * and the decider (the coordinator or a delegate). Without one, it says that the request closed with no answer. A request that has a
   * record in the owner decision file is refused, and so is a decision file that can not be read. A relayed settlement adds the fixed
   * relayed marker to the row: the row names the coordinator as its decider and is no owner answer. A linked close copies the stored
   * link. A linked relay needs a stored option key and a point in `relayScope`. The default scope is empty.
   * A relay of a request that changed needs `since`, and a `since` that is not the stored time stops the relay.
   */
  closeRequest(id: string, settlement?: RequestSettlement, relayScope?: readonly string[]): Promise<CliResult<RequestClosed>>;
  /**
   * Add one row to the decision log, with the next decision number, and no waiting entry. The row names its decider, who is never the
   * owner. A relayed answer has the relayed marker, as a relayed close has. The value is the new number. It writes no owner record and
   * no profile record.
   */
  logDecision(input: DecisionLogInput): Promise<CliResult<string>>;
  checkApproval(id: string, approval: RecordApproval, ref: string): Promise<CliResult<void>>;
  /** Read a settled go for this reference and head. Use the owner store even when the record check can skip approval. */
  proveApproval(id: string, point: string, ref: string, head: string): Promise<ApprovalProofResult>;
  /**
   * Check approval again under the state lock with the reference and head from the recipe check.
   * The check runs even if the board has the same record. The item must still name the worker, or name none if `worker` is null.
   * On success, commit only the board file with the new stage, closed state and head. Remove the item from each queue row.
   * The same record makes no change. A different head on the item gives exit 1 and makes no change.
   */
  recordChecked(id: string, checked: CheckedRecord, worker: string | null, approval: RecordApproval): Promise<CliResult<ItemRecorded>>;
  /**
   * Take the worker off an item: delete the worker key, keep the state and the stage, and add the former worker to the list of
   * former workers of the item. This is the only way to remove a worker from an item.
   */
  unassignItem(id: string): Promise<CliResult<ItemUnassigned>>;
  /** The rows of the queue, in file order. */
  listQueue(): Promise<CliResult<readonly QueueRow[]>>;
  /** Add a row to the queue, change a row, or move it. */
  setQueueRow(input: QueueRowInput): Promise<CliResult<QueueRowSet>>;
  /**
   * Read an open request for the owner, before the prompt and with no lock. A hosted tracker kind, a guard that is off, a number that
   * is unknown or closed or answered, a request that fails the strict read and an owner decision file that cannot be read each stop
   * with an error. A row of the log with an owner key is no answer unless the owner decision file holds the record of its request text.
   */
  decisionRequest(id: string): Promise<CliResult<DecisionRequestRead>>;
  /** Read the proof status of one request without a lock or write. */
  decisionRead(id: string): Promise<CliResult<DecisionRead>>;
  /**
   * Record the owner answer: the owner record first, then the board copies in one commit. The state lock holds the checks, the
   * folder of the records, the call of `writeProof` and the commit. A failure after `writeProof` says in its remedy line whether the
   * answer is saved, so the same command finishes the copies. The caller gives the time once, after the owner said yes.
   */
  recordDecision(input: DecisionRecordCall, writeProof: DecisionProofWriter): Promise<CliResult<DecisionRecorded>>;
}
