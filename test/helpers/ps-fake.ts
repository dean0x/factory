import { exited, type RunHandler } from './fake-deps.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The text that `ps -o lstart=` prints in UTC, with a space before a one-digit day. */
export const lstartText = (ms: number): string => {
  const date = new Date(ms);
  const two = (value: number): string => String(value).padStart(2, '0');
  const clock = `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`;
  return `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, ' ')} ${clock} ${date.getUTCFullYear()}\n`;
};

/** A fake `ps` that knows the start of each pid in `starts`. A pid that is not there makes `ps` fail, as for a process that is gone. */
export const psStarts =
  (starts: Readonly<Record<number, number>>): RunHandler =>
  (call) => {
    const start = starts[Number(call.args[3])];
    return start === undefined ? exited(1) : exited(0, lstartText(start));
  };

/** A start that is before every event of a test. */
export const LONG_AGO = Date.parse('2001-01-01T00:00:00Z');

/**
 * A fake `ps` for the start of panes: it answers the read of one pid and the read of more pids in one call. `startOf` gives the start
 * of a pid, or undefined for a process that is gone. By default each process started long ago.
 */
export const psPanes =
  (startOf: (pid: number) => number | undefined = () => LONG_AGO): RunHandler =>
  (call) => {
    const pids = (call.args.at(-1) ?? '').split(',').map(Number);
    const rows = pids.flatMap((pid) => {
      const start = startOf(pid);
      return start === undefined ? [] : [{ pid, text: lstartText(start) }];
    });
    if (rows.length === 0) return exited(1);
    return exited(0, rows.map(({ pid, text }) => (call.args.includes('pid=') ? `${String(pid).padStart(5, ' ')} ${text}` : text)).join(''));
  };

/** The path of the stat file that Linux keeps for one process. */
export const procStatPath = (pid: number): string => `/proc/${pid}/stat`;

/**
 * The text of a Linux stat file. The command name sits in parentheses and can hold spaces and parentheses. Field 22 is the start of the
 * process in clock ticks since boot; the other fields are filler.
 */
export const procStatText = (pid: number, command: string, startTicks: number | string): string =>
  `${pid} (${command}) S 1 1 1 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 ${startTicks} 12345678 900 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0\n`;
