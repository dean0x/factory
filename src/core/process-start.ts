import { processStart } from '../names.js';
import type { Deps } from './deps.js';
import { err, ok, type Result } from './result.js';
import { toolNames } from './tools.js';

/**
 * The start of one process, for the token lock. The value is only compared with another value of this same function on this machine,
 * never with the clock and never with a value from another machine. What it means depends on the platform:
 * - On Linux it is the time since boot of the machine. The kernel counts it in clock ticks, so a step of the wall clock (a time
 *   service, a resume of a virtual machine) does not move the start of a process that runs.
 * - On macOS and any other platform it is the UTC start second in milliseconds since the epoch. The `ps -o lstart=` call
 *   uses the C locale and UTC. The parser reads that text as UTC.
 * This module never reads the clock. Refresh, stop and status use the same `ps` read on all platforms to compare the start with hook
 * timestamps.
 * Reset and watch use the elapsed time instead (`paneProcessStart`).
 */

/**
 * The clock ticks in one second of the start field of a Linux stat file. The kernel gives this field in ticks of USER_HZ, which is
 * 100 on every Linux platform (proc(5) and sysconf(_SC_CLK_TCK)), so the tolerance of the lock keeps its meaning in milliseconds.
 */
const USER_HZ = 100;

/** The milliseconds in one clock tick: 10, a whole number, so a start in ticks gives a whole number of milliseconds. */
const MS_PER_TICK = 1000 / USER_HZ;

/** The most bytes of a stat file that the call reads. A real stat file has far fewer, so a larger file is no stat file. */
const MAX_STAT_BYTES = 4096;

/** The field of a Linux stat file with the start, counted from 1. The fields 1 and 2 are the pid and the command name in parentheses. */
const STAT_START_FIELD = 22;

/** The number of the first field after the command name: the state of the process. */
const FIRST_FIELD_AFTER_NAME = 3;

/** One field of the start in a stat file: digits only. */
const TICKS_TEXT = /^[0-9]+$/;

/** The milliseconds since the epoch for UTC text from `ps -o lstart=`, or null if the text or date is invalid. */
export const startMsOfLstart = (text: string): number | null => {
  const match = processStart.lstart.exec(text);
  if (match === null) return null;
  const [, monthName = '', dayText = '', hourText = '', minuteText = '', secondText = '', yearText = ''] = match;
  const month = processStart.months.findIndex((name) => name === monthName);
  const [day, hour, minute, second, year] = [dayText, hourText, minuteText, secondText, yearText].map(Number);
  if (month < 0 || day === undefined || hour === undefined || minute === undefined || second === undefined || year === undefined) return null;
  const ms = Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(ms);
  // Date can roll an out-of-range part into the next part. Check each part against the input.
  const sameParts =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return sameParts && ms >= 0 ? ms : null;
};

/**
 * The milliseconds since boot for the text of a Linux stat file, or null for text of any other form. The command name in field 2 can
 * hold spaces and parentheses, so the fields are counted from the text after the last closing parenthesis.
 */
export const startMsOfStat = (text: string): number | null => {
  const nameEnd = text.lastIndexOf(')');
  if (nameEnd < 0) return null;
  const ticksText = text
    .slice(nameEnd + 1)
    .trim()
    .split(/\s+/)[STAT_START_FIELD - FIRST_FIELD_AFTER_NAME];
  if (ticksText === undefined || !TICKS_TEXT.test(ticksText)) return null;
  const ms = Number(ticksText) * MS_PER_TICK;
  return Number.isSafeInteger(ms) ? ms : null;
};

const unreadable = (pid: number, reason: string): string => `cannot read the start of the process ${pid}: ${reason}`;

const startFromPs = async (deps: Deps, pid: number): Promise<Result<number, string>> => {
  const ran = await deps.run(toolNames.ps, ['-o', 'lstart=', '-p', String(pid)], { timeoutMs: processStart.timeoutMs, utc: true });
  if (!ran.ok) return err(ran.error.message);
  if (ran.value.exitCode !== 0) return err(unreadable(pid, `ps ended with code ${ran.value.exitCode}`));
  const start = startMsOfLstart(ran.value.stdout);
  return start === null ? err(unreadable(pid, 'ps gave text of another form')) : ok(start);
};

/** The whole start second as Unix milliseconds, from the UTC time that `ps` prints. */
export const processStartSecondOf = async (deps: Deps, pid: number): Promise<Result<number, string>> =>
  Number.isSafeInteger(pid) && pid > 0 ? startFromPs(deps, pid) : err(unreadable(pid, 'it is not a pid'));

/** One line of the bulk read: the pid, then the start as `ps -o lstart=` prints it. */
const PID_AND_START = /^ *([1-9][0-9]*) (.*)$/;

/**
 * The whole start second of each process, by pid, from one `ps` call for all of them. A pid that `ps` does not name, and a line of
 * another form, have no entry. A `ps` that fails or runs past the limit is an error. With no pid there is no call.
 */
export const processStartSecondsOf = async (deps: Deps, pids: readonly number[]): Promise<Result<ReadonlyMap<number, number>, string>> => {
  const asked = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  if (asked.length === 0) return ok(new Map());
  const ran = await deps.run(toolNames.ps, ['-o', 'pid=', '-o', 'lstart=', '-p', asked.join(',')], { timeoutMs: processStart.timeoutMs, utc: true });
  if (!ran.ok) return err(ran.error.message);
  if (ran.value.exitCode !== 0) return err(`cannot read the start of the processes: ps ended with code ${ran.value.exitCode}`);
  return ok(new Map(ran.value.stdout.split('\n').flatMap((line): readonly (readonly [number, number])[] => {
    const [, pid = '', text = ''] = PID_AND_START.exec(line) ?? [];
    const start = startMsOfLstart(text);
    return start === null ? [] : [[Number(pid), start]];
  })));
};

const startFromStat = async (deps: Deps, pid: number): Promise<Result<number, string>> => {
  const read = await deps.fs.readTextLimited(`/proc/${pid}/stat`, MAX_STAT_BYTES);
  if (!read.ok) return err(read.error.message);
  const start = startMsOfStat(read.value);
  return start === null ? err(unreadable(pid, 'the stat file has text of another form')) : ok(start);
};

/**
 * When the process with this pid started, in milliseconds (see the header of this file for what the value means on each platform).
 * On Linux the call reads the stat file of the process. On any other platform it runs `ps` with the C locale and UTC.
 * A pid that is not a positive whole number, a read that fails or a `ps` that runs past the limit, a process that is gone, and any
 * text that is not the one form of the answer are an error. The text of the file or of the output is never repeated.
 */
export const processStartOf = async (deps: Deps, pid: number): Promise<Result<number, string>> => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return err(unreadable(pid, 'it is not a pid'));
  return deps.platform.os === 'linux' ? startFromStat(deps, pid) : startFromPs(deps, pid);
};
