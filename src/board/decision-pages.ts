import { join } from 'node:path';
import { z } from 'zod';
import { asSentence, failure, type CliResult } from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { isPlainPath, stateBlobTextOf, stateEntriesForCommit, stateHeadOf, type TreeEntry } from '../core/git.js';
import { checkRemoteVisibility, remoteVisibilityMessage } from '../core/remote-visibility.js';
import { canonicalRequestText, requestHashOf } from '../core/request-hash.js';
import { ok, type Result } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { resolved, type ResolveDecision } from '../decisions/capture.js';
import { readDecisionPage, renderDecisionPage, type CapturedDecision, type DecisionPage } from '../decisions/page.js';
import { boardIds, commandLines, commandText, decisionPages, files, maxFileBytes, privateFile, requestWords, waitingKeys } from '../names.js';
import { textHasToken } from '../safety/secrets.js';
import { saveDecisionPageLocked, type BoardChange, type BoardPage, type BoardTexts } from '../state/board-commit.js';
import { stateRel, type Layout } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { withStateLock } from '../state/state-lock.js';
import { strictRequestOf } from './decide.js';
import { parseDecisionLog, parseWaiting } from './files.js';
import { requestTextForPage } from './request-text.js';
import { answeredRequestOf, type RequestLinkRules } from './requests.js';

const EVENT_LIMIT = 20_000;
const REQUEST_EVENT_LIMIT = 64;
const EVENT_BYTES = maxFileBytes * 2 + 4096;
const evidenceFiles = [files.waiting, files.decisionLog] as const;
const indexPath = `${stateRel.decisionPages}/${decisionPages.indexFile}`;
const indexText = `# Decision log\n\nEach page records one ${requestWords.request} and its answer or close.\n`;
const repairCommand = commandLines.decisionsRepair;
const repairHint = `Run "${commandText(repairCommand)}".`;
const eventFolder = (layout: Layout) => join(layout.runtimeDir, decisionPages.eventFolder);
const idPattern = `${decisionPages.idPrefix}[0-7][0-9A-HJKMNP-TV-Z]{25}`;
const pagePattern = new RegExp(`^\\d{4}/(?:0[1-9]|1[0-2])/${idPattern}\\.md$`);
const pagePrefix = `${stateRel.decisionPages}/`;
const validPagePath = (path: string): boolean =>
  isPlainPath(path) && path.startsWith(pagePrefix) && pagePattern.test(path.slice(pagePrefix.length));
const mark = z.string().regex(/^(open|end):[0-9a-f]{64}$/);
const eventSchema = z.strictObject({
  version: z.literal(1), decision: z.string().regex(boardIds.canonicalRequest),
  step: z.enum(['raise', 'document', 'end']), id: z.string().regex(new RegExp(`^${idPattern}$`)),
  before: mark.nullable(), after: mark, page: z.string(),
});
type EventData = Readonly<z.output<typeof eventSchema>>;
type Step = EventData['step'];
export interface KeptDecisionEvent {
  readonly name: string;
  readonly data: EventData;
  readonly capture: CapturedDecision;
  readonly source: string;
}
const eventName = ({ decision, step, after }: EventData) => `${decision}-${step}-${after.slice(after.indexOf(':') + 1)}${decisionPages.eventSuffix}`;
const eventText = ({ version, decision, step, id, before, after, page }: EventData): string =>
  `${JSON.stringify({ version, decision, step, id, before, after, page })}\n`;
const goodTransition = (step: Step, before: string | null, after: string | null): after is string =>
  after !== null && after !== before && after.startsWith(step === 'end' ? 'end:' : 'open:') &&
  (step === 'raise' ? before === null : before?.startsWith('open:') === true);

/** Count the names, including files that cannot be read. Take no lock and write nothing. */
export const listDecisionEvents = async (deps: Deps, layout: Layout): Promise<CliResult<readonly string[]>> => {
  const dir = eventFolder(layout);
  const plain = await requireNoLinks(deps, layout.home, [dir]);
  if (!plain.ok) return plain;
  const found = await deps.fs.lstatInfo(dir);
  if (!found.ok) return found;
  if (found.value === null) return ok([]);
  if (found.value.kind !== 'dir' || (deps.uid !== null &&
    (found.value.uid !== deps.uid || found.value.mode !== privateFile.folderMode))) return failure('The decision event folder is not private.');
  const names = await deps.fs.listLimited(dir, EVENT_LIMIT + 1);
  if (!names.ok) return names;
  return names.value.length > EVENT_LIMIT ? failure('The decision event folder has too many entries.') : ok([...names.value].sort());
};

const readText = async (deps: Deps, layout: Layout, path: string, maxBytes: number, privateOnly = false): Promise<CliResult<string | null>> => {
  const plain = await requireNoLinks(deps, layout.home, [path]);
  if (!plain.ok) return plain;
  const read = await deps.fs.openChecked(path, { uid: deps.uid, maxBytes, decode: 'fatal', ...(privateOnly ? {} : { access: 'content' }) });
  if (!read.ok) return read;
  if (read.value.state === 'absent') return ok(null);
  if (read.value.state !== 'opened' || read.value.text === null ||
    (privateOnly && deps.uid !== null && read.value.info.mode !== privateFile.fileMode)) return failure(`Cannot read ${path} as a plain text file.`);
  return ok(read.value.text);
};

const safeRequest = (text: string, decision: string, rules: RequestLinkRules | undefined): boolean => {
  if (!textHasToken(text)) return true;
  // Keep a full head only in an exact request with the same checks as owner proof.
  const parsed = answeredRequestOf(text);
  if (!parsed.ok || parsed.value[waitingKeys.id] !== decision) return false;
  const checked = strictRequestOf({ top: {}, items: [{ id: decision, record: parsed.value }] }, decision);
  return checked.ok && checked.value.canonical === text && requestTextForPage(checked.value, rules) === text;
};

const safeCapture = (header: DecisionPage, rules: RequestLinkRules | undefined): Result<CapturedDecision, string> =>
  renderDecisionPage(header.request === null || safeRequest(header.request, header.decision, rules) ? header :
    { ...header, request: null, redactions: header.redactions + 1 });

/** Read one event. Never return or display damaged text. */
export const readDecisionEvent = async (
  deps: Deps, layout: Layout, name: string, rules?: RequestLinkRules,
): Promise<CliResult<KeptDecisionEvent>> => {
  const shown = JSON.stringify(displayLine(name, 110));
  if (!/^D-[1-9][0-9]{0,8}-(?:raise|document|end)-[0-9a-f]{64}\.json$/.test(name)) return failure(`The decision event ${shown} is invalid.`);
  const bad = () => failure(`The decision event ${name} is invalid.`);
  const text = await readText(deps, layout, join(eventFolder(layout), name), EVENT_BYTES, true);
  if (!text.ok || text.value === null) return failure(`Cannot read the decision event ${name}.`);
  const json = parseJsonText(text.value);
  if (!json.ok) return bad();
  const parsed = eventSchema.safeParse(json.value);
  if (!parsed.success) return bad();
  const data = parsed.data;
  if (eventText(data) !== text.value || eventName(data) !== name || !goodTransition(data.step, data.before, data.after)) return bad();
  const header = readDecisionPage(data.page);
  if (!header.ok || header.value.id !== data.id || header.value.decision !== data.decision ||
    (header.value.resolved_at !== null) !== (data.step === 'end')) return bad();
  const capture = safeCapture(header.value, rules);
  if (!capture.ok || capture.value.text !== data.page) return bad();
  return ok({ name, data, capture: capture.value, source: text.value });
};

/** Read by the known path only. The page must name the same request and id as its path. */
export const readStoredDecisionPage = async (
  deps: Deps, layout: Layout, path: string, decision: string,
): Promise<CliResult<{ readonly header: DecisionPage; readonly text: string } | null>> => {
  if (!validPagePath(path) || !boardIds.canonicalRequest.test(decision)) {
    return failure('The decision page path or number is invalid.');
  }
  const text = await readText(deps, layout, join(layout.stateDir, path), maxFileBytes);
  if (!text.ok || text.value === null) return text.ok ? ok(null) : text;
  return pageOfText(text.value, path, decision);
};

const pageOfText = (text: string, path: string, decision: string): CliResult<CapturedDecision> => {
  const read = readDecisionPage(text);
  if (!read.ok) return failure(read.error);
  if (read.value.decision !== decision) return failure(`The decision page does not belong to ${decision}.`);
  const rendered = renderDecisionPage(read.value);
  return rendered.ok && rendered.value.path === path && rendered.value.text === text
    ? ok(rendered.value) : failure('The decision page does not match its saved form.');
};

const committedText = async (deps: Deps, dir: string, path: string, entry: TreeEntry): Promise<CliResult<string>> =>
  !['100644', '100755'].includes(entry.mode) || entry.size === null || entry.size > maxFileBytes
    ? failure(`The last commit has no readable ${path}.`) : stateBlobTextOf(deps, dir, entry.id);

const priorPage = async (deps: Deps, layout: Layout, path: string, decision: string): Promise<CliResult<DecisionPage | null>> => {
  const { stateDir } = layout;
  const head = await stateHeadOf(deps, stateDir);
  if (!head.ok) return head;
  const entries = await stateEntriesForCommit(deps, stateDir, head.value, [path]);
  if (!entries.ok) return entries;
  const entry = entries.value.get(path);
  if (entry === undefined) return ok(null);
  const text = await committedText(deps, stateDir, path, entry);
  if (!text.ok) return text;
  const page = pageOfText(text.value, path, decision);
  return page.ok ? ok(page.value.header) : page;
};

const markOf = (texts: BoardTexts, decision: string): CliResult<string | null> => {
  const waiting = parseWaiting(texts.get(files.waiting) ?? '');
  if (!waiting.ok) return waiting;
  const log = parseDecisionLog(texts.get(files.decisionLog) ?? '');
  if (!log.ok) return log;
  const open = waiting.value.items.find(({ id }) => id === decision);
  const end = log.value.rows.find(({ id }) => id === decision);
  if (open !== undefined && end !== undefined) return failure(`Both board files name ${decision}.`);
  const row = open ?? end;
  if (row === undefined) return ok(null);
  const canonical = canonicalRequestText(row.record);
  return canonical.ok ? ok(`${open === undefined ? 'end' : 'open'}:${requestHashOf(canonical.value)}`) : failure(canonical.error);
};

const atHead = async (deps: Deps, layout: Layout, decision: string): Promise<CliResult<{ head: string | null; mark: string | null }>> => {
  const { stateDir } = layout;
  const head = await stateHeadOf(deps, stateDir);
  if (!head.ok) return head;
  const entries = await stateEntriesForCommit(deps, stateDir, head.value, evidenceFiles);
  if (!entries.ok) return entries;
  const texts = new Map<string, string>();
  for (const path of evidenceFiles) {
    const entry = entries.value.get(path);
    if (entry === undefined) return failure(`The last commit has no readable ${path}.`);
    const text = await committedText(deps, stateDir, path, entry);
    if (!text.ok) return text;
    texts.set(path, text.value);
  }
  const found = markOf(texts, decision);
  return found.ok ? ok({ head: head.value, mark: found.value }) : found;
};

const eventsFor = async (deps: Deps, layout: Layout, decision: string, rules: RequestLinkRules | undefined) => {
  const names = await listDecisionEvents(deps, layout);
  if (!names.ok) return names;
  const selected = names.value.filter((name) => name.toUpperCase().startsWith(`${decision}-`));
  if (selected.length > REQUEST_EVENT_LIMIT) return failure(`Too many decision events name ${decision}.`);
  const events: KeptDecisionEvent[] = [];
  for (const name of selected) {
    const event = await readDecisionEvent(deps, layout, name, rules);
    if (!event.ok) return event;
    events.push(event.value);
  }
  return ok(events);
};

const chainAt = (events: readonly KeptDecisionEvent[], mark: string | null): CliResult<readonly KeptDecisionEvent[]> => {
  const chain: KeptDecisionEvent[] = [];
  for (let i = 0; i <= events.length && mark !== null; i += 1) {
    const matching = events.filter(({ data }) => data.after === mark);
    const event = matching[0];
    if (event === undefined) break;
    if (matching.length !== 1 || chain.includes(event) || (chain[0] !== undefined && chain[0].data.id !== event.data.id)) {
      return failure('The kept decision events do not agree.');
    }
    chain.push(event);
    mark = event.data.before;
  }
  return ok(chain);
};

const precedingEvents = async (
  deps: Deps, layout: Layout, decision: string, before: string | null, rules: RequestLinkRules | undefined,
): Promise<CliResult<readonly KeptDecisionEvent[]>> => {
  const kept = await eventsFor(deps, layout, decision, rules);
  if (!kept.ok || kept.value.length === 0) return kept;
  const head = await atHead(deps, layout, decision);
  if (!head.ok) return head;
  return head.value.mark === before ? chainAt(kept.value, before) : ok([]);
};

const keepEvent = async (
  deps: Deps, layout: Layout, data: EventData, checkLock: CheckLock, rules: RequestLinkRules | undefined,
): Promise<CliResult<KeptDecisionEvent>> => {
  const name = eventName(data);
  const dir = eventFolder(layout);
  const path = join(dir, name);
  const source = eventText(data);
  if (Buffer.byteLength(source) > EVENT_BYTES) return failure('The decision event is too large.');
  const held = await checkLock();
  if (!held.ok) return held;
  for (const folder of [layout.runtimeDir, dir]) {
    const plain = await requireNoLinks(deps, layout.home, [folder]);
    if (!plain.ok) return plain;
    const made = await deps.fs.mkdirOne(folder, privateFile.folderMode);
    if (!made.ok) return made;
  }
  const listed = await listDecisionEvents(deps, layout);
  if (!listed.ok) return listed;
  if (listed.value.length >= EVENT_LIMIT) return failure('The decision event folder is full.');
  const found = listed.value.find((entry) => entry.toLowerCase() === name.toLowerCase());
  if (found !== undefined) {
    const old = await readDecisionEvent(deps, layout, found, rules);
    if (!old.ok) return old;
    if (old.value.source === source) return old;
    if (old.value.data.before !== data.before) return failure(`The decision event ${name} names another change.`);
  }
  const plain = await requireNoLinks(deps, layout.home, [path]);
  if (!plain.ok) return plain;
  const stillHeld = await checkLock();
  if (!stillHeld.ok) return stillHeld;
  const written = await deps.fs.writeTextAtomic(path, source, dir, privateFile.fileMode);
  return written.ok ? readDecisionEvent(deps, layout, name, rules) : written;
};

const removeEvents = async (
  deps: Deps, layout: Layout, events: readonly KeptDecisionEvent[], checkLock: CheckLock, rules: RequestLinkRules | undefined,
): Promise<void> => {
  for (const { name, source } of events) {
    const read = await readDecisionEvent(deps, layout, name, rules);
    const held = await checkLock();
    if (!held.ok) return;
    const path = join(eventFolder(layout), name);
    if (!read.ok || read.value.source !== source || !(await requireNoLinks(deps, layout.home, [path])).ok || !(await deps.fs.removeFile(path)).ok) {
      deps.warn(`The decision event ${name} was not removed. ${repairHint}`);
      return;
    }
  }
};

const plannedPage = async (
  deps: Deps, layout: Layout, capture: CapturedDecision, expected: string | null,
): Promise<CliResult<BoardPage>> => {
  const index = await readText(deps, layout, join(layout.stateDir, indexPath), maxFileBytes);
  if (!index.ok) return index;
  return ok({ path: capture.path, expected, text: capture.text, ...(index.value === null ? { index: indexText } : {}) });
};

type Seed = () => Result<CapturedDecision, string> | null;
type Prepare = NonNullable<BoardChange['preparePage']>;
type PageEdit = (page: DecisionPage) => Result<CapturedDecision, string> | Promise<Result<CapturedDecision, string>>;
interface PageOptions { readonly mode?: 'cached' | 'fresh'; readonly rules?: RequestLinkRules }

/** Open before the state lock. The returned page callbacks run inside the board change lock. */
export const openDecisionPages = async (deps: Deps, layout: Layout, { mode = 'cached', rules }: PageOptions = {}) => {
  const visibility = await checkRemoteVisibility(deps, layout, mode);
  const remoteLine = remoteVisibilityMessage(visibility);
  if (visibility === 'not-checked') deps.warn(remoteLine);
  const prepare = (step: Step, seed: Seed, edit?: PageEdit): Prepare => async (before, updates, checkLock) => {
    const base = seed();
    if (base === null) return ok(null);
    if (!base.ok) return failure(base.error);
    const { decision } = base.value.header;
    if (!validPagePath(base.value.path) || !boardIds.canonicalRequest.test(decision)) return failure('The decision page path or number is invalid.');
    const old = markOf(before, decision);
    if (!old.ok) return old;
    const next = markOf(new Map([...before, ...updates]), decision);
    if (!next.ok) return next;
    if (!goodTransition(step, old.value, next.value)) return failure(`The board change does not match the ${step} of ${decision}.`);

    const stored = await readStoredDecisionPage(deps, layout, base.value.path, decision);
    const chain = step === 'raise' ? ok([]) : await precedingEvents(deps, layout, decision, old.value, rules);
    const latest = chain.ok ? chain.value[0]?.capture.header : undefined;
    const committed = step === 'raise' || latest !== undefined ? ok(null) : await priorPage(deps, layout, base.value.path, decision);
    const prior = latest ?? (committed.ok ? committed.value : null) ?? base.value.header;
    const changed = edit === undefined ? base : await edit(prior);
    if (!changed.ok) return failure(changed.error);
    const captured = safeCapture(changed.value.header, rules);
    if (!captured.ok) return failure(captured.error);
    const capture = captured.value;
    if (capture.path !== base.value.path || capture.header.decision !== decision ||
      (capture.header.resolved_at !== null) !== (step === 'end')) return failure(`The decision page for ${decision} has an invalid change.`);
    const event = await keepEvent(deps, layout, {
      version: 1, step, decision, id: capture.header.id, before: old.value, after: next.value, page: capture.text,
    }, checkLock, rules);
    if (!event.ok) deps.warn(`The event for ${decision} was not kept. ${asSentence(event.error.message)}`);
    if (visibility === 'public') {
      const result = event.ok ? `The event for ${decision} stays in the state store. ${repairHint}` : `No decision page was saved for ${decision}.`;
      deps.warn(`${remoteLine} ${result}`);
      return ok(null);
    }
    if (!stored.ok) return stored;
    if (!chain.ok) return chain;
    if (!committed.ok) return committed;
    const page = await plannedPage(deps, layout, capture, stored.value?.text ?? null);
    if (!page.ok) return page;
    return ok({ ...page.value, afterCommit: (held) => removeEvents(deps, layout,
      [...chain.value].reverse().concat(event.ok ? [event.value] : []), held, rules) });
  };

  const repair = (decision: string): Promise<CliResult<{ readonly committed: boolean }>> => {
    if (!boardIds.canonicalRequest.test(decision)) return Promise.resolve(failure('The decision number is invalid.'));
    if (mode !== 'fresh' || visibility === 'public') return Promise.resolve(failure(visibility === 'public' ? remoteLine : 'Repair needs a fresh remote check.'));
    return withStateLock(deps, layout, async (checkLock) => {
      const events = await eventsFor(deps, layout, decision, rules);
      if (!events.ok) return events;
      if (events.value.length === 0) return ok({ committed: false });
      const head = await atHead(deps, layout, decision);
      if (!head.ok) return head;
      const chain = chainAt(events.value, head.value.mark);
      if (!chain.ok) return chain;
      const abandoned = events.value.filter(({ data }) => data.before === head.value.mark);
      const latest = chain.value[0];
      if (latest === undefined && abandoned.length === 0) return failure(`The last commit does not show which events happened for ${decision}.`);
      let result: CliResult<{ readonly committed: boolean }> = ok({ committed: false });
      if (latest !== undefined) {
        const read = await readStoredDecisionPage(deps, layout, latest.capture.path, decision);
        if (!read.ok) return read;
        const page = await plannedPage(deps, layout, latest.capture, read.value?.text ?? null);
        if (!page.ok) return page;
        result = await saveDecisionPageLocked(deps, layout, head.value.head, page.value, repairCommand, checkLock);
      } else {
        const current = await stateHeadOf(deps, layout.stateDir);
        if (!current.ok) return current;
        if (current.value !== head.value.head) return failure('The last state commit changed.');
      }
      // Keep the newest event until its predecessors are gone. It connects them to the board evidence.
      if (result.ok) await removeEvents(deps, layout, [...abandoned, ...[...chain.value].reverse()], checkLock, rules);
      return result;
    });
  };

  return {
    raise: (seed: Seed) => prepare('raise', seed),
    document: (seed: Seed, edit: PageEdit) => prepare('document', seed, edit),
    end: (seed: Seed, answer: (page: DecisionPage) => ResolveDecision) => prepare('end', seed, (page) => resolved(page, answer(page))),
    repair,
  };
};
