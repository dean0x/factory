import { notReady, safetyRefusal, type CliResult } from '../cli/errors.js';
import { holdsAnyOwnCommand, hookSettingsPlaceOf, missingHookEvents, turnsHooksOff } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { processStartSecondOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { isRecord } from '../migrate/inspect.js';
import { claudeSettingKeys, commandLines, commands, commandText, hookNames, lastSeen, maxFileBytes, paneElapsed, roles, type HookEvent } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { OwnSessionRead } from './last-seen.js';
import { passesLostFolder, requireWorkerFolder } from './folder.js';
import { readCheckedFile, readWorkerRecord, workerFolderOf, type NamedPath, type WorkerRecord } from './registry.js';

/**
 * The checks that `worker reset` and `self reset` share before they type a line into a session pane. Each check stands alone and
 * returns a `CliResult`: a session that is not ready is exit 3, and a link where a plain file must be is exit 4. A command that
 * names `again` gets it back in the remedy line, as the command to run again after the fix (without the program name).
 */

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** The milliseconds in an elapsed time as `ps` prints it, or null for text of any other form or a part out of range. */
const elapsedMsOf = (text: string): number | null => {
  const match = paneElapsed.etime.exec(text);
  if (match === null) return null;
  const [, daysText = '0', hoursText = '0', minutesText = '', secondsText = ''] = match;
  const [days, hours, minutes, seconds] = [daysText, hoursText, minutesText, secondsText].map(Number);
  if (days === undefined || hours === undefined || minutes === undefined || seconds === undefined) return null;
  if (hours >= HOURS_PER_DAY || minutes >= MINUTES_PER_HOUR || seconds >= SECONDS_PER_MINUTE) return null;
  return (((days * HOURS_PER_DAY + hours) * MINUTES_PER_HOUR + minutes) * SECONDS_PER_MINUTE + seconds) * MS_PER_SECOND;
};

/**
 * When the process of a pane started, in milliseconds since the epoch: the time of now minus the time that `ps` says the process
 * runs. The clock is read after `ps` returns, so a slow `ps` makes the start later, and a line check against the start gets
 * stricter. The pid stays the same through the start chain of a launch, so the pane pid is the process of the session. The call runs
 * with the default environment, so the locale is C. A pid that is not a positive integer, a `ps` that fails or runs past the limit,
 * empty output (the process is gone) and any text that is not the one form of the answer are exit 3. The text of the output is never
 * repeated.
 */
export const paneProcessStart = async (deps: Deps, pid: number, again: string): Promise<CliResult<number>> => {
  const unreadable = () =>
    notReady('cannot read when the process of the pane started', `Look at the pane in tmux. Then run "${commandText(again)}" again.`);
  if (!Number.isSafeInteger(pid) || pid <= 0) return unreadable();
  const ran = await deps.run(toolNames.ps, ['-o', 'etime=', '-p', String(pid)], { timeoutMs: paneElapsed.timeoutMs });
  const now = deps.now().getTime();
  if (!ran.ok || ran.value.exitCode !== 0) return unreadable();
  const elapsed = elapsedMsOf(ran.value.stdout);
  return elapsed === null ? unreadable() : ok(now - elapsed);
};

/** Why an event from before the start of the process says nothing about the session. */
const LINE_NOT_LATER = 'the last-seen line is not later than the start of the session';

/** True when the event is later than the start. The inclusive boundary also takes the start itself. A text that is no time is not later. */
export const isLineAfterStart = (eventAt: string, start: number, boundary: 'strict' | 'inclusive'): boolean => {
  const at = Date.parse(eventAt);
  return Number.isFinite(at) && (at > start || (boundary === 'inclusive' && at === start));
};

/**
 * Compare the last-seen time with the process start. Reset and watch use a strict bound on the elapsed-time estimate.
 * Refresh, stop and status use the first millisecond of the start second from `ps`. A report in that second counts, but an earlier
 * second does not. Refuse an invalid timestamp in either case (exit 3).
 */
export const requireLineAfterStart = (
  eventAt: string, start: number, again: string, boundary: 'strict' | 'inclusive' = 'strict',
): CliResult<void> => {
  if (isLineAfterStart(eventAt, start, boundary)) return ok(undefined);
  return notReady(
    LINE_NOT_LATER,
    `Wait until the session reports, or look at the pane in tmux. Then run "${commandText(again)}" again.`,
  );
};

export interface ResumeFileRequest {
  /** The folders above the file, from the top down. Each one is checked: a link is exit 4. */
  readonly folders: readonly NamedPath[];
  readonly file: NamedPath;
  readonly again: string;
}

export interface ResumeFile {
  /** How long ago the file changed, in milliseconds. 0 for a time in the future. */
  readonly ageMs: number;
}

/**
 * The resume notes file must be a plain file with text. It is read through `readCheckedFile`, so no link is followed and no more
 * than `maxFileBytes` are read. A file that is missing, empty (also only white space), above the limit or of the wrong kind is
 * exit 3, and the refusal names the file. A link, in the file or in a folder above it, is exit 4. The text is not repeated.
 */
export const requireResumeFile = async (deps: Deps, request: ResumeFileRequest): Promise<CliResult<ResumeFile>> => {
  const { folders, file, again } = request;
  const write = `Write the notes for the next turn of the session to ${file.path}. Then run "${commandText(again)}" again.`;
  const read = await readCheckedFile(deps, folders, file, maxFileBytes);
  if (!read.ok) return read;
  const found = read.value;
  if (found.state === 'absent') return notReady(`${file.what} is missing: ${file.path}`, write);
  if (found.state === 'invalid') {
    return found.cause === 'link'
      ? safetyRefusal(
          `cannot use ${file.path}: ${found.reason}`,
          `Replace the link with a plain file that holds the notes. Then run "${commandText(again)}" again.`,
        )
      : notReady(`cannot use ${file.path}: ${found.reason}`, write);
  }
  if (found.text.trim() === '') return notReady(`${file.what} is empty: ${file.path}`, write);
  const info = await deps.fs.statInfo(file.path);
  if (!info.ok) return info;
  if (info.value === null) return notReady(`${file.what} is missing: ${file.path}`, write);
  return ok({ ageMs: Math.max(0, deps.now().getTime() - info.value.mtimeMs) });
};

export interface SettingsRequest {
  /** The session folder: the work copy of a worker, or the coordinator folder. */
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
 * A link at the session folder, its `.claude` folder or the file stops the read. Parent folders are not checked.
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
  | { readonly state: 'not-parsed'; readonly file: string }
  | { readonly state: 'link'; readonly file: string; readonly reason: string; readonly part: 'file' | 'folder' };

/**
 * Read the hook settings file of the session folder and name the events that lack the own command, with the own matcher where an
 * event needs one (`missingHookEvents`). Refuse a link at the session folder, its `.claude` folder or the file.
 * Parent folders are not checked. The read changes nothing.
 */
export const readHookSettings = async (deps: Deps, folder: string): Promise<CliResult<HookSettingsRead>> => {
  const { folders, file } = settingsPartsOf(folder);
  const read = await readCheckedFile(deps, folders, file, maxFileBytes);
  if (!read.ok) return read;
  const found = read.value;
  if (found.state === 'invalid' && found.cause === 'link') return ok({ state: 'link', file: file.path, reason: found.reason, part: found.part });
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
export const readWorkerHookSettings = async (deps: Deps, home: string, worker: WorkerRecord): Promise<CliResult<HookSettingsRead>> => {
  if (worker.folder !== undefined) {
    const checked = await requireWorkerFolder(deps, home, worker);
    if (!checked.ok) return checked;
  }
  return readHookSettings(deps, workerFolderOf(worker));
};

/** Why no hook event comes from a session with this settings file. */
export const hooksOffReason = (file: string): string =>
  `${claudeSettingKeys.disableAllHooks} is true in ${file}, so Claude Code runs no hook`;

/**
 * The settings file of the session folder that turns every hook off, or null. The failure is a fault of the file system, or a
 * folder of the user that failed its check. With `allowLostFolder`, a folder that is gone or became a link gives null.
 */
export const hooksOffFileOf = async (
  deps: Deps, home: string, worker: WorkerRecord, allowLostFolder = false,
): Promise<CliResult<string | null>> => {
  const lost = await passesLostFolder(deps, worker, allowLostFolder);
  if (!lost.ok) return lost;
  if (lost.value) return ok(null);
  const read = await readWorkerHookSettings(deps, home, worker);
  if (!read.ok) return read;
  return ok(read.value.state === 'plain' && read.value.hooksOff ? read.value.file : null);
};

/** What the last-seen line says about the program that runs now in the pane of a worker. */
export type LiveSessionRead =
  | OwnSessionRead
  /** The event is not from the process of the pane, or the start of that process is not known. */
  | { readonly state: 'unknown'; readonly why: 'not-current'; readonly reason: string }
  /** The settings file turns every hook off, so the last event says nothing about the work after it. */
  | { readonly state: 'unknown'; readonly why: 'hooks-off'; readonly reason: string; readonly file: string };

export interface LiveSessionRequest {
  readonly home: string;
  readonly workerId: string;
  /** The process of the live pane of the worker. */
  readonly pid: number;
  /** The first millisecond of the start second of the process, when the caller read it. */
  readonly startMs?: number;
  /** For a dismiss: a folder of the user that is gone or became a link is no doubt about the session. */
  readonly allowLostFolder?: true;
}

/**
 * The last-seen line of a worker with a live pane, as a fact about the session that runs now. The state is unknown when the settings
 * of the work copy turn every hook off, and when the event is older than the start second of the process. A worker with no valid
 * record has no known work copy, so only the time counts. The failure is a fault of the file system only.
 */
export const readLiveSession = async (deps: Deps, request: LiveSessionRequest, seen: OwnSessionRead): Promise<CliResult<LiveSessionRead>> => {
  const record = await readWorkerRecord(deps, request.home, request.workerId);
  if (!record.ok) return record;
  const file = record.value.state === 'valid'
    ? await hooksOffFileOf(deps, request.home, record.value.record, request.allowLostFolder === true)
    : ok(null);
  if (!file.ok) return file;
  if (file.value !== null) return ok({ state: 'unknown', why: 'hooks-off', reason: hooksOffReason(file.value), file: file.value });
  const eventAt = seen.state === 'valid' ? seen.line[lastSeen.keys.eventAt] : null;
  if (eventAt === null) return ok(seen);
  const start = request.startMs === undefined ? await processStartSecondOf(deps, request.pid) : ok(request.startMs);
  if (!start.ok) return ok({ state: 'unknown', why: 'not-current', reason: start.error });
  return ok(isLineAfterStart(eventAt, start.value, 'inclusive') ? seen : { state: 'unknown', why: 'not-current', reason: LINE_NOT_LATER });
};

/**
 * The hook settings file of the session folder must hold the own command of every hook event of the fixed list, and must not turn
 * every hook off (`readHookSettings`). The caller sees what the session does through these events. A missing event, the key that
 * turns every hook off, a file that is not there and a file that does not parse are exit 3. A link is exit 4.
 */
export const requireOwnHooks = async (deps: Deps, request: SettingsRequest): Promise<CliResult<void>> => {
  const settings = await readHookSettings(deps, request.folder);
  if (!settings.ok) return settings;
  const found = settings.value;
  if (found.state === 'link') {
    return safetyRefusal(
      `cannot use ${found.file}: ${found.reason}`,
      `Replace the link with a plain ${found.part}. Run "${commandText(commands.upgrade)}", then "${commandText(request.then)}".`,
    );
  }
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
