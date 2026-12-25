import { declaredFields, itemTarget, rowTarget } from '../board/fields.js';
import { displayOf } from '../board/item-display.js';
import { boardView, queueView, requestView } from '../board/list-view.js';
import { joinTokens } from '../board/token-join.js';
import { failure, usageError, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { boardDocKeys, boardWords, capitalize, commands, flags, flagText, maxDisplayWidth, schemaIds, usageNames } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { gatherMachine } from '../workers/machine.js';
import { readPower } from '../workers/power.js';
import { readStatus } from '../workers/status-read.js';
import { readHomeTag } from '../workers/usage-key.js';
import { resolveUsageTarget, type UsageCall } from '../workers/usage-target.js';
import { readUsage, usageIsFresh } from '../workers/usage.js';
import type { WorkItemPort } from '../workers/work-items.js';
import { openBoard, type OpenBoard } from './board-open.js';
import { boardBox, boardQueueLines, boardWorkersView, boxInnerWidth } from './board-view.js';
import { epicOf } from '../board/epics.js';
import { machineFactsOf, machineOutput } from './machine.js';
import { queueRowsJsonOf } from './queue.js';
import { requestRowsOf } from './request.js';
import { usageFactsOf, usageLines } from './usage.js';
import { workerRowsOf } from './worker-list.js';

export interface BoardOptions {
  readonly home: string | undefined;
  readonly width: string | undefined;
  readonly json: boolean;
  readonly tokenmeter: string | undefined;
  readonly usageDataDir: string | undefined;
}

type SectionName = keyof typeof boardWords.headings;

interface SectionContent {
  readonly facts: unknown;
  readonly lines: readonly OutLine[];
  readonly warnings?: readonly string[];
}

interface Section extends SectionContent {
  readonly name: SectionName;
  readonly error: string | null;
}

const sectionOf = <T>(name: SectionName, read: CliResult<T>, build: (value: T) => SectionContent): Section => read.ok
  ? { name, error: null, ...build(read.value) }
  : { name, error: read.error.message, facts: null, lines: [{ level: 'text', text: `${boardWords.fault}: ${read.error.message}` }] };

const widthOf = (options: BoardOptions): CliResult<number> => {
  if (options.json || options.width === undefined) return ok(maxDisplayWidth);
  const width = Number(options.width);
  return boardWords.widthPattern.test(options.width) && Number.isInteger(width) && width >= boardWords.minWidth && width <= maxDisplayWidth
    ? ok(width)
    : usageError(`${flagText(flags.width)} takes a whole number from ${boardWords.minWidth} to ${maxDisplayWidth}`);
};

const readItems = async (board: OpenBoard) => {
  const items = await board.connector.listItems({ all: false });
  if (!items.ok) return items;
  const tracks = await board.connector.listTracks();
  return tracks.ok ? ok({ items: items.value, tracks: tracks.value }) : tracks;
};

/** A section and all its process calls share one deadline. Cancel its timer on every exit. */
const readInTime = async <T>(deps: Deps, read: (timed: Deps, signal: AbortSignal) => Promise<CliResult<T>>): Promise<CliResult<T>> => {
  const controller = new AbortController();
  const deadline = deps.now().getTime() + boardWords.sectionTimeoutMs;
  const timed: Deps = {
    ...deps,
    run: (command, args, options) => {
      const remaining = deadline - deps.now().getTime();
      if (controller.signal.aborted || remaining <= 0) return Promise.resolve(failure(boardWords.lateSection));
      return deps.run(command, args, { ...options, timeoutMs: Math.min(remaining, options?.timeoutMs ?? remaining) });
    },
  };
  const late = deps.sleep(boardWords.sectionTimeoutMs, controller.signal).then(() => failure(boardWords.lateSection));
  try {
    return await Promise.race([
      read(timed, controller.signal).then((result) => deps.now().getTime() >= deadline ? failure(boardWords.lateSection) : result),
      late,
    ]);
  } finally {
    controller.abort();
  }
};

const readSections = async (deps: Deps, board: OpenBoard, workItems: WorkItemPort, usageCall: UsageCall) => {
  const { home, config, connector } = board;
  const [requests, workers, items, queue, machine, usage, tag] = await Promise.all([
    readInTime(deps, () => connector.listRequests()),
    readInTime(deps, (timed) => readStatus(timed, { home, config, workItems })),
    readInTime(deps, () => readItems(board)),
    readInTime(deps, () => connector.listQueue()),
    readInTime(deps, async (timed) => {
      const [report, power] = await Promise.all([gatherMachine(timed, home, config.core.limits), readPower(timed)]);
      return ok({ report, power });
    }),
    readInTime(deps, async (timed, signal) => {
      const read = await readUsage(timed, usageCall, signal);
      if (read.state === usageNames.ok || read.state === 'not_installed' || read.state === 'not_collected') return ok(read);
      return failure(read.line);
    }),
    readInTime(deps, async (timed) => ok(await readHomeTag(timed, home))),
  ]);
  return { requests, workers, items, queue, machine, usage, tag };
};

const boardLines = (
  sections: Readonly<Record<SectionName, Section>>,
  width: number,
  requestCount: number | null,
  queueLines: readonly OutLine[],
): readonly OutLine[] => {
  const boxOf = (section: Section) => boardBox(capitalize(boardWords.headings[section.name]), section.lines, width);
  return [
    ...boxOf(sections.usage),
    ...(requestCount === null ? [] : [{ level: 'text' as const, text: `${boardWords.requestsOpen} ${requestCount}` }]),
    ...boxOf(sections.workers),
    ...queueLines,
    ...[sections.requests, sections.queue, sections.machine, sections.items].flatMap(boxOf),
  ].map(({ level, text }) => ({ level, text: displayLine(text, width) }));
};

/** Read each section without a lock. A fault hides that section, not the facts of the other sections. */
export const runBoard = async (
  deps: Deps,
  options: BoardOptions,
  registry: RecipeRegistry,
  workItems: WorkItemPort,
): Promise<CliResult<CommandOutput>> => {
  const width = widthOf(options);
  if (!width.ok) return width;
  const usageCall = resolveUsageTarget(options);
  if (!usageCall.ok) return usageCall;
  const opened = await openBoard(deps, options.home, registry, commands.board);
  if (!opened.ok) return opened;
  const { home, config } = opened.value;
  const rowFields = declaredFields(config.core.board, rowTarget);
  const { requests, workers, items, queue, machine, usage, tag } = await readSections(deps, opened.value, workItems, usageCall.value);
  const now = deps.now();
  const homeTag = tag.ok ? tag.value : null;
  const meter = usage.ok && usage.value.state === usageNames.ok ? usage.value : null;
  const fresh = meter !== null && usageIsFresh(meter, now);
  const rows = workers.ok ? workerRowsOf(workers.value.entries) : [];
  const joined = joinTokens({ workers: rows, estimates: meter?.estimates ?? null, homeTag, fresh });
  const inner = boxInnerWidth(width.value);
  const sections = {
    requests: sectionOf(boardDocKeys.requests, requests, (read) => ({ facts: requestRowsOf(read), lines: requestView(read) })),
    workers: sectionOf(boardDocKeys.workers, workers, (status) => ({ facts: rows, lines: boardWorkersView(rows, joined, now, inner), warnings: status.warnings })),
    items: sectionOf(boardDocKeys.items, items, (read) => ({
      facts: read.items.slice(0, boardWords.maxItems).map((item) => ({ id: item.id, ...displayOf(item), epic: epicOf(item) })),
      lines: boardView({ ...read, board: config.entry.board, fields: declaredFields(config.core.board, itemTarget), all: false }),
    })),
    queue: sectionOf(boardDocKeys.queue, queue, (read) => ({ facts: queueRowsJsonOf(read, rowFields), lines: queueView({ rows: read, fields: rowFields }) })),
    machine: sectionOf(boardDocKeys.machine, machine, ({ report, power }) => ({ facts: machineFactsOf(report, power), lines: machineOutput(home, report, power).lines })),
    usage: sectionOf(boardDocKeys.usage, usage, (read) => ({ facts: usageFactsOf(read), lines: usageLines(read, inner, now) })),
  };
  const queueLines = boardQueueLines(fresh ? meter?.sourceQueue ?? null : null, homeTag, width.value);
  const facts = Object.values(sections);
  return ok({
    lines: boardLines(sections, width.value, requests.ok ? requests.value.length : null, queueLines),
    width: width.value,
    json: {
      schema: schemaIds.board,
      [boardDocKeys.home]: home,
      ...Object.fromEntries(facts.map((section) => [section.name, section.facts])),
      [boardDocKeys.workerEstimates]: workers.ok ? rows.map(({ id }) => joined.cells.get(id)?.estimate ?? null) : null,
      [boardDocKeys.itemsMore]: items.ok ? Math.max(0, items.value.items.length - boardWords.maxItems) : 0,
      [boardDocKeys.faults]: facts.flatMap((section) => section.error === null ? [] : [{ [boardDocKeys.section]: section.name, [boardDocKeys.error]: section.error }]),
    },
    warnings: [...facts.flatMap((section) => section.warnings ?? []), ...joined.notes],
    failed: facts.every((section) => section.error !== null),
  });
};
