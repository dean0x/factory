import { failure, notReady, usageError, type CliResult } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';
import { relayLineOf, typeRelayLine } from '../comms/typing.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import {
  boardIds, commandLines, commands, commandText, flags, flagText, lastSeen, relayWords, requestWords, roles, schemaIds,
} from '../names.js';
import { confirmRelay } from './confirm.js';
import { readOwnLastSeen, type LastSeen } from './last-seen.js';
import { requireRecord, type CopyWorkerRecord } from './registry.js';
import {
  requireFreshSession, requireIdleSession, requireLivePane, requireOutOfView, requireSamePane, type WorkerTarget,
} from './reset.js';

/**
 * Relay checks, in order. All refusals come before the keys, except a failed key run or confirm.
 *  1. Check the command words and the exact request id (exit 2).
 *  2. Read the worker record (exit 2 or 4).
 *  3. Require a closed request (exit 1, or exit 2 for an unknown id).
 *  4. Build and check the line before any worker pane read (exit 1).
 *  5. Check the live bound pane, view, fresh session and idle prompt (exit 1 to 4).
 *  6. Check the mode, choices and single-pane input. Load the line. Check the same pane and idle event. Date and submit the line (exit 1, 3 or 4).
 *  7. After the keys, check for a later event from the same session (exit 1 or 3).
 */
export interface RelayRequest extends WorkerTarget {
  readonly id: string;
}

export interface RelayOutcome {
  readonly workerId: string;
  readonly decision: string;
  readonly paneId: string;
}

/** Where the request stands on the board of the node. */
interface RequestStand {
  readonly kind: 'closed' | 'open' | 'unknown';
}

type ReadState = (id: string) => Promise<CliResult<RequestStand>>;

const requireClosedRequest = async (readState: ReadState, id: string): Promise<CliResult<void>> => {
  const read = await readState(id);
  if (!read.ok) return read;
  const { kind } = read.value;
  switch (kind) {
    case 'closed':
      return ok(undefined);
    case 'open':
      return failure(
        `${requestWords.request} ${id} is still open`,
        `Answer it with "${commandText(commands.decide)} ${id} <option>". Then relay it.`,
      );
    case 'unknown':
      return usageError(
        `there is no ${requestWords.request} ${id}`,
        `Run "${commandText(commandLines.requestList)}" to see the open ${requestWords.requests}.`,
      );
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
};

const checkRelayPane = async (deps: Deps, target: WorkerTarget, record: CopyWorkerRecord, again: string) => {
  const live = await requireLivePane(deps, target, again);
  if (!live.ok) return live;
  const placed = requireOutOfView(live.value, target, again);
  if (!placed.ok) return placed;
  const start = await requireFreshSession(deps, record, live.value, again);
  if (!start.ok) return start;
  const session = await requireIdleSession(deps, target, live.value.paneId, start.value, again);
  return session.ok ? ok({ pane: live.value, idle: session.value }) : session;
};

const requireSameIdleEvent = async (
  deps: Deps, { home, workerId }: WorkerTarget, paneId: string, idle: LastSeen, again: string,
): Promise<CliResult<void>> => {
  const seen = await readOwnLastSeen(deps, home, workerId);
  if (!seen.ok) return seen;
  const { sessionId, eventAt } = lastSeen.keys;
  if (seen.value.state === 'valid' && seen.value.line[sessionId] === idle[sessionId] && seen.value.line[eventAt] === idle[eventAt]) {
    return ok(undefined);
  }
  return notReady(
    `the last-seen line of the ${roles.worker} ${workerId} changed while the checks ran`,
    `Look at the pane ${paneId} in tmux. Wait until the session is idle. Then run "${commandText(again)}" again.`,
  );
};

export const checkRelayIds = (workerId: string, id: string): CliResult<void> => {
  if (!isSlug(workerId)) return usageError(`the ${roles.worker} id is not a slug`, `Use an id from "${commandText(commandLines.workerList)}".`);
  if (!boardIds.canonicalRequest.test(id)) return usageError('the relay needs a canonical decision id', relayWords.useDecisionId());
  return ok(undefined);
};

export const relayWorker = async (deps: Deps, request: RelayRequest, readState: ReadState): Promise<CliResult<RelayOutcome>> => {
  const { home, workerId, id } = request;
  const words = checkRelayIds(workerId, id);
  if (!words.ok) return words;
  const tail = `${flagText(flags.decision)} ${id}`;
  const again = `${commandLines.workerRelay} ${workerId} ${tail}`;
  const worker = await requireRecord(deps, home, workerId, commandText(commandLines.workerRelay), tail);
  if (!worker.ok) return worker;
  if ('folder' in worker.value) return usageError(`cannot relay to the ${roles.worker} ${workerId}: it uses a folder`);
  const closed = await requireClosedRequest(readState, id);
  if (!closed.ok) return closed;
  const line = relayLineOf(id);
  if (!line.ok) return line;
  const checked = await checkRelayPane(deps, request, worker.value, again);
  if (!checked.ok) return checked;
  const { pane, idle } = checked.value;
  const { paneId } = pane;
  const rebind = async () => {
    const bound = await requireSamePane(deps, request, pane, again);
    return bound.ok ? requireSameIdleEvent(deps, request, paneId, idle, again) : bound;
  };
  const typed = await typeRelayLine(deps, paneId, line.value, `Then run "${commandText(again)}" again.`, rebind);
  if (!typed.ok) return typed;
  const sessionBefore = idle[lastSeen.keys.sessionId];
  const confirmed = await confirmRelay(deps, { home, paneId, workerId, id, typedAt: typed.value, sessionBefore, again });
  if (!confirmed.ok) return confirmed;
  return ok({ workerId, decision: id, paneId });
};

export const relayOutput = ({ workerId, decision, paneId }: RelayOutcome): CommandOutput => ({
  lines: [
    { level: 'ok', text: `Pointed the ${roles.worker} ${workerId} to ${decision} in pane ${paneId}.` },
    { level: 'text', text: `Run "${commandText(commandLines.workerWatch)} ${workerId}" to see the next report.` },
  ],
  json: { schema: schemaIds.workerRelay, id: workerId, decision, pane: paneId, confirmed: true },
  warnings: [],
  failed: false,
});
