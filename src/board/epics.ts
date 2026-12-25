import { failure, usageError, type CliResult } from '../cli/errors.js';
import { slug } from '../config/primitives.js';
import { ok } from '../core/result.js';
import { isRecord } from '../migrate/inspect.js';
import { boardIds, boardKeys, epicKeys, epicLimits, files } from '../names.js';
import type { BoardEpic, BoardItem, EpicAdded, EpicInput, EpicList, EpicPriority } from './contract.js';
import type { Edit } from './edit.js';
import type { BoardDoc } from './files.js';
import { storedLineIssue } from './text.js';

type EpicPatch = Omit<BoardEpic, typeof boardKeys.id>;

const titleIssue = (title: string): string | null => storedLineIssue(title, epicLimits.maxTitleChars);

const priorityOf = (value: unknown): EpicPriority | undefined => epicLimits.priorities.find((priority) => priority === value);

const epicRecord = (id: string, title: string, project?: string, priority?: EpicPriority): BoardEpic =>
  ({ id, title, ...(project === undefined ? {} : { project }), ...(priority === undefined ? {} : { priority }) });

const epicOfRecord = (entry: unknown, index: number): CliResult<BoardEpic> => {
  const place = `${files.board}: epic ${index + 1}`;
  if (!isRecord(entry)) return failure(`${place} is not an object`);
  const { id, title, project, priority } = entry;
  if (typeof id !== 'string' || !boardIds.epic.test(id)) return failure(`${place} has a bad id`);
  if (typeof title !== 'string' || titleIssue(title) !== null) return failure(`${place} (${id}) has a bad title`);
  if (project !== undefined && (typeof project !== 'string' || !slug.safeParse(project).success)) return failure(`${place} (${id}) has a bad project`);
  const rank = priorityOf(priority);
  if (priority !== undefined && rank === undefined) return failure(`${place} (${id}) has a bad priority`);
  const known = [boardKeys.id, boardKeys.title, epicKeys.project, epicKeys.priority];
  if (Object.keys(entry).some((key) => !known.some((name) => key === name))) return failure(`${place} (${id}) has an unknown key`);
  return ok(epicRecord(id, title, project, rank));
};

export const epicsOf = (top: Readonly<Record<string, unknown>>): CliResult<readonly BoardEpic[]> => {
  if (!Object.hasOwn(top, boardKeys.epics)) return ok([]);
  const list = top[boardKeys.epics];
  if (!Array.isArray(list)) return failure(`${files.board}: "${boardKeys.epics}" is not a list`);
  if (list.length > epicLimits.maxRecords) return failure(`${files.board}: the board has more than ${epicLimits.maxRecords} epics`);
  const epics: BoardEpic[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const epic = epicOfRecord(entry, index);
    if (!epic.ok) return epic;
    if (seen.has(epic.value.id)) return failure(`${files.board}: the epic id ${epic.value.id} is used twice`);
    seen.add(epic.value.id);
    epics.push(epic.value);
  }
  return ok(epics);
};

/** The stored epic text of an item, or null if there is none. */
export const epicOf = (item: BoardItem): string | null => {
  const value = item.record[boardKeys.epic];
  return typeof value === 'string' ? value : null;
};

export const checkEpicInput = (input: EpicInput, projects: readonly string[]): CliResult<Partial<EpicPatch>> => {
  const { title, project, priority } = input;
  if (title !== undefined) {
    const issue = titleIssue(title);
    if (issue !== null) return usageError(`the epic title ${issue}`);
  }
  if (project !== undefined && !projects.includes(project)) return usageError('the epic project is not in the config');
  const rank = priorityOf(priority);
  if (priority !== undefined && rank === undefined) return usageError(`the epic priority must be one of: ${epicLimits.priorities.join(', ')}`);
  return ok({ ...(title === undefined ? {} : { title }), ...(project === undefined ? {} : { project }), ...(rank === undefined ? {} : { priority: rank }) });
};

export const findEpic = (doc: BoardDoc, id: string): CliResult<BoardEpic> => {
  const found = doc.epics.find((epic) => epic.id === id);
  if (found !== undefined) return ok(found);
  const known = doc.epics.length === 0 ? 'the board has no epics' : `the epics are: ${doc.epics.map((epic) => epic.id).join(', ')}`;
  return usageError(`unknown epic id; ${known}`);
};

const nextEpicId = (doc: BoardDoc): CliResult<string> => {
  const { prefix, maxNumber } = epicLimits;
  const top = `${prefix}${maxNumber}`;
  const item = doc.items.find((entry) => epicOf(entry) === top);
  if (doc.epics.some((entry) => entry.id === top)) return failure(`the epic numbers are used up: epic ${top} holds the last one`);
  if (item !== undefined) return failure(`the epic numbers are used up: item ${item.id} holds ${top}`);
  const numberOf = (id: string | null): number => id !== null && boardIds.epic.test(id) ? Number(id.slice(prefix.length)) : 0;
  const highestRecord = doc.epics.reduce((highest, entry) => Math.max(highest, numberOf(entry.id)), 0);
  const highest = doc.items.reduce((max, entry) => Math.max(max, numberOf(epicOf(entry))), highestRecord);
  return ok(`${prefix}${highest + 1}`);
};

export const addEpicIn = (doc: BoardDoc, input: EpicPatch, fromLabel?: string): CliResult<Edit<EpicAdded>> => {
  if (doc.epics.length >= epicLimits.maxRecords) return usageError(`the board has at most ${epicLimits.maxRecords} epics`);
  const id = nextEpicId(doc);
  if (!id.ok) return id;
  const epic = epicRecord(id.value, input.title, input.project, input.priority);
  const top = { ...doc.top, [boardKeys.epics]: [...doc.epics, epic] };
  if (fromLabel === undefined) return ok({ top, value: { epic, moved: 0 } });
  let moved = 0;
  const items = doc.items.map((item) => {
    if (epicOf(item) !== fromLabel) return item.record;
    moved++;
    return { ...item.record, [boardKeys.epic]: epic.id };
  });
  if (moved === 0) return usageError('no item has that exact epic label');
  return ok({ top: { ...top, [boardKeys.items]: items }, value: { epic, moved } });
};

export const updateEpicIn = (doc: BoardDoc, id: string, patch: Partial<EpicPatch>): CliResult<Edit<BoardEpic>> => {
  const found = findEpic(doc, id);
  if (!found.ok) return found;
  const current = found.value;
  const { title, project, priority } = { ...current, ...patch };
  if (title === current.title && project === current.project && priority === current.priority) return ok({ top: null, value: current });
  const epic = epicRecord(current.id, title, project, priority);
  return ok({ top: { ...doc.top, [boardKeys.epics]: doc.epics.map((entry) => entry.id === id ? epic : entry) }, value: epic });
};

export const removeEpicIn = (doc: BoardDoc, id: string): CliResult<Edit<string>> => {
  const found = findEpic(doc, id);
  if (!found.ok) return found;
  const item = doc.items.find((entry) => epicOf(entry) === id);
  if (item !== undefined) return failure(`item ${item.id} names the epic ${id}`);
  const remaining = doc.epics.filter((entry) => entry.id !== id);
  if (remaining.length > 0) return ok({ top: { ...doc.top, [boardKeys.epics]: remaining }, value: id });
  const { [boardKeys.epics]: _epics, ...top } = doc.top;
  return ok({ top, value: id });
};

export const listEpicsIn = (doc: BoardDoc): EpicList => {
  const ids = new Set(doc.epics.map((epic) => epic.id));
  const unmatchedItems = doc.items.filter((item) => {
    const value = epicOf(item);
    return value !== null && !ids.has(value);
  }).length;
  return { epics: doc.epics, unmatchedItems };
};
