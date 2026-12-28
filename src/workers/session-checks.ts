import { notReady, type CliResult } from '../cli/errors.js';
import { holdsAnyOwnCommand, hookSettingsPlaceOf, missingHookEvents, turnsHooksOff } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { processStartSecondOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { isRecord } from '../migrate/inspect.js';
import { claudeSettingKeys, commandLines, commands, commandText, hookNames, lastSeen, maxFileBytes, roles, type HookEvent } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { promptStateOf, readOwnCoordinatorSession, readOwnLastSeen, type OwnSessionRead } from './last-seen.js';
import { requireWorkerFolder } from './folder.js';
import { readCheckedFile, readWorkerRecord, workerFolderOf, type NamedPath, type WorkerRecord } from './registry.js';

/** Why an event from before the start of the process says nothing about the session. */
const LINE_NOT_LATER = 'the last-seen line is not later than the start of the session';

/** True when the event is at or after the start. A text that is no time is not later. */
export const isLineAfterStart = (eventAt: string, start: number): boolean => {
  const at = Date.parse(eventAt);
  return Number.isFinite(at) && at >= start;
};

interface SettingsRequest {
  /** The session folder: the work copy or folder of a worker, or the coordinator folder. */
  readonly folder: string;
  /** The command that starts the session again, without the program name: for example `restart alpha` or `reboot`. */
  readonly then: string;
  /** The id of the worker of the folder. Absent for the coordinator folder. */
  readonly worker?: string;
}

/** Check the session folder, its `.claude` folder and the hook settings file, in that order. Do not check parent folders. */
const settingsPartsOf = (folder: string): { readonly folders: readonly NamedPath[]; readonly file: NamedPath } => {
  const place = hookSettingsPlaceOf(folder);
  return {
    folders: [{ path: folder, what: 'the session folder' }, { path: place.claudeFolder, what: 'the settings folder' }],
    file: { path: place.file, what: 'the hook settings file' },
  };
};

/**
 * The hook events that lack the own command, the idle value, and the key that turns every hook off, of a parsed settings file.
 * An absent file has no own hook.
 * A file that does not parse, exceeds the limit or has the wrong kind has its own state.
 */
export type HookSettingsRead =
  | {
      readonly state: 'plain';
      readonly file: string;
      readonly missing: readonly HookEvent[];
      readonly idleCompaction: boolean | null;
      readonly hasOwnHook: boolean;
      readonly hooksOff: boolean;
    }
  | { readonly state: 'not-parsed'; readonly file: string };

/**
 * Read the hook settings file of the session folder and name the events that lack the own command, with the own matcher where an
 * event needs one (`missingHookEvents`). The read changes nothing.
 */
export const readHookSettings = async (deps: Deps, folder: string): Promise<CliResult<HookSettingsRead>> => {
  const { folders, file } = settingsPartsOf(folder);
  const read = await readCheckedFile(deps, folders, file, maxFileBytes);
  if (!read.ok) return read;
  const found = read.value;
  if (found.state === 'invalid') return ok({ state: 'not-parsed', file: file.path });
  if (found.state === 'absent') {
    return ok({ state: 'plain', file: file.path, missing: hookNames.events, idleCompaction: null, hasOwnHook: false, hooksOff: false });
  }
  const json = parseJsonText(found.text);
  if (!json.ok || !isRecord(json.value)) return ok({ state: 'not-parsed', file: file.path });
  const settings = json.value;
  const hooks = settings[claudeSettingKeys.hooks];
  if (hooks !== undefined && (!isRecord(hooks) || hookNames.events.some((event) => Object.hasOwn(hooks, event) && !Array.isArray(hooks[event])))) {
    return ok({ state: 'not-parsed', file: file.path });
  }
  const idle = settings[claudeSettingKeys.idleCompaction];
  return ok({
    state: 'plain',
    file: file.path,
    missing: missingHookEvents(settings),
    idleCompaction: typeof idle === 'boolean' ? idle : null,
    hasOwnHook: holdsAnyOwnCommand(settings),
    hooksOff: turnsHooksOff(settings),
  });
};

/** Read the hook settings of a recorded worker. Check a folder of the user before access. */
export const readWorkerHookSettings = async (deps: Deps, worker: WorkerRecord): Promise<CliResult<HookSettingsRead>> => {
  if (worker.folder !== undefined) {
    const checked = await requireWorkerFolder(deps, worker);
    if (!checked.ok) return checked;
  }
  return readHookSettings(deps, workerFolderOf(worker));
};

/** Why no hook event comes from a session with this settings file. */
export const hooksOffReason = (file: string): string =>
  `${claudeSettingKeys.disableAllHooks} is true in ${file}, so Claude Code runs no hook`;

/**
 * The settings file of the session folder that turns every hook off, or null. The failure is a fault of the file system only. A
 * folder that is gone, or not fit for a launch does not keep its session: a stop and a dismiss can still end it.
 */
export const hooksOffFileOf = async (deps: Deps, worker: WorkerRecord): Promise<CliResult<string | null>> => {
  const read = await readHookSettings(deps, workerFolderOf(worker));
  if (!read.ok) return read;
  return ok(read.value.state === 'plain' && read.value.hooksOff ? read.value.file : null);
};

export interface LiveSessionRequest {
  readonly home: string;
  readonly workerId: string;
  /** The process of the live pane of the worker. */
  readonly pid: number;
  readonly again: string;
}

type ReportedSession = Extract<OwnSessionRead, { state: 'valid' }>;
type UnknownSession = Extract<OwnSessionRead, { state: 'unknown' }>;

/** Read the event after the process check so a turn that starts during that check is visible. */
const readCurrentSession = async <T extends ReportedSession>(
  deps: Deps, pid: number, read: () => Promise<CliResult<T | UnknownSession>>,
): Promise<CliResult<T | UnknownSession>> => {
  const start = await processStartSecondOf(deps, pid);
  if (!start.ok) return ok({ state: 'unknown', reason: start.error });
  const seen = await read();
  if (!seen.ok || seen.value.state === 'unknown') return seen;
  const eventAt = seen.value.line[lastSeen.keys.eventAt];
  if (eventAt === null || promptStateOf(seen.value.line, 'required') === null) {
    return ok({ state: 'unknown', reason: 'the last-seen line does not show its state' });
  }
  return ok(isLineAfterStart(eventAt, start.value) ? seen.value : { state: 'unknown', reason: LINE_NOT_LATER });
};

export const readLiveCoordinator = async (deps: Deps, home: string, pid: number) => {
  const hooks = await requireOwnHooks(deps, { folder: layoutOf(home).coordinatorDir, then: commands.refresh });
  if (!hooks.ok) return ok({ state: 'unknown', reason: hooks.error.message } as const);
  return readCurrentSession(deps, pid, async () => {
    const seen = await readOwnCoordinatorSession(deps, home);
    if (!seen.ok) return seen;
    if (seen.value.state === 'valid') return ok(seen.value);
    return ok({ state: 'unknown', reason: seen.value.state === 'absent' ? 'the session pointer is absent' : seen.value.reason });
  });
};

/** Read the hooks before the final event read. The event must belong to the process that runs now. */
export const readLiveSession = async (deps: Deps, request: LiveSessionRequest): Promise<CliResult<OwnSessionRead>> => {
  const { home, workerId, pid, again } = request;
  const record = await readWorkerRecord(deps, home, workerId);
  if (!record.ok) return record;
  if (record.value.state !== 'valid') return ok({ state: 'unknown', reason: `the ${roles.worker} has no valid record` });
  const folder = await requireWorkerFolder(deps, record.value.record, again);
  if (!folder.ok) return folder;
  const hooks = await requireOwnHooks(deps, { folder: workerFolderOf(record.value.record), then: again, worker: workerId });
  if (!hooks.ok) return ok({ state: 'unknown', reason: hooks.error.message });
  return readCurrentSession(deps, pid, () => readOwnLastSeen(deps, home, workerId));
};

/**
 * The hook settings file of the session folder must hold the own command of every hook event of the fixed list, and must not turn
 * every hook off (`readHookSettings`). The caller sees what the session does through these events. A missing event, the key that
 * turns every hook off, a file that is not there and a file that does not parse are exit 3.
 */
export const requireOwnHooks = async (deps: Deps, request: SettingsRequest): Promise<CliResult<void>> => {
  const settings = await readHookSettings(deps, request.folder);
  if (!settings.ok) return settings;
  const found = settings.value;
  if (found.state === 'plain' && found.hooksOff) {
    const start = request.worker === undefined
      ? `Then run "${commandText(commands.reboot)}" outside the tmux session.`
      : `When the ${roles.worker} waits at its prompt, end its pane. Then run "${commandText(commandLines.workerResume)} ${request.worker}".`;
    return notReady(
      `cannot tell what the session does: ${hooksOffReason(found.file)}`,
      `Remove ${claudeSettingKeys.disableAllHooks} from ${found.file}. ${start}`,
    );
  }
  const missing = found.state === 'not-parsed' ? hookNames.events : found.missing;
  if (missing.length === 0) return ok(undefined);
  return notReady(
    `the hook settings ${found.file} lack the events: ${missing.join(', ')}`,
    `Run "${commandText(commands.upgrade)}", then "${commandText(request.then)}".`,
  );
};
