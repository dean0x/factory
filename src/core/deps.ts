import type { CliResult } from '../cli/errors.js';
import type { GuardSource } from '../guards/types.js';

export type PathKind = 'file' | 'dir' | 'other';

/** The kind of a path itself: a link is a `link`, and `lstat` does not follow it. */
export type LinkKind = PathKind | 'link';

/** What a path is and who may use it. A link is followed. */
export interface PathInfo {
  readonly kind: PathKind;
  /** The device and inode identify the file independently of its name. */
  readonly dev: number;
  readonly ino: number;
  /** The id of the user that owns the path. */
  readonly uid: number;
  /** The permission bits only: 0o777 at most. */
  readonly mode: number;
  /** The time of the last change of the content, in milliseconds since the epoch. */
  readonly mtimeMs: number;
  /** The size of a file in bytes. A link is followed, so the size is the size of the target. */
  readonly size: number;
}

/** What a read of the whole file gives: its size, the SHA-256 of its bytes as hex, and its text when the file is small. */
export interface FileDigest {
  readonly size: number;
  readonly sha256: string;
  /** The text of the bytes that the hash covers, or null when the file has more than the limit of the call. */
  readonly text: string | null;
}

/**
 * How a read decodes the bytes of a file. `lenient` turns each byte sequence that is not UTF-8 into U+FFFD. `fatal` fails the read
 * for such a sequence, so a caller that writes the text back never writes a changed file. A byte order mark stays in the text in
 * both modes.
 */
export type TextDecode = 'lenient' | 'fatal';

/**
 * What a path itself is, with no link followed. A link has the kind `link` and no other fact. Any other path has the facts of
 * `PathInfo`.
 */
export type LinkInfo = PathInfo | { readonly kind: 'link' };

/**
 * Why `openChecked` refuses a file before it reads a byte: the file is not a regular file, another account owns it, a group or other
 * users can write it, or it holds more bytes than the cap of the call.
 */
export type CheckedFault = 'wrong-kind' | 'otherOwner' | 'writableByOthers' | 'size';

export interface CheckedOpenRequest {
  /** The user that must own the file. Null on a platform with no user ids: then the call makes no owner check. */
  readonly uid: number | null;
  /** The most bytes of the file. A file with more bytes is refused. Null reads no byte: the call gives the facts of the file only. */
  readonly maxBytes: number | null;
  /** A content read checks kind and size, but does not require a specific owner or mode. */
  readonly access?: 'content';
  /** How the bytes become text. The default is `lenient`. */
  readonly decode?: TextDecode;
}

/**
 * What `openChecked` finds. `info` holds the facts of the open file. `bytes` is the count of bytes that the call read from the open
 * file, also when the read or the decode failed, so a caller can charge a budget. `refused` is a file that failed a check, and none of
 * it was read, unless it grew past the cap after the size check. `unreadable` is a read that failed after the first byte, or bytes
 * that are not UTF-8 for a `fatal` decode. `text` is null when the call had no `maxBytes`.
 */
export type CheckedOpen =
  | { readonly state: 'absent' }
  | { readonly state: 'link' }
  | { readonly state: 'refused'; readonly fault: CheckedFault; readonly info: PathInfo; readonly bytes: number }
  | { readonly state: 'unreadable'; readonly info: PathInfo; readonly bytes: number }
  | { readonly state: 'opened'; readonly info: PathInfo; readonly text: string | null; readonly bytes: number };

export interface Fs {
  readText(path: string): Promise<CliResult<string>>;
  /**
   * Read the file as a stream, and hash all of its bytes. A link is followed unless the caller asks for `no-follow`.
   * The text comes from the same bytes as the
   * hash, so the text that a person sees is the text that the hash covers. A file with more than `textLimit` bytes gives
   * no text; the size and the hash still cover the whole file. The read stops at `maxBytes` plus one byte: the value is
   * null for a file with more than `maxBytes` bytes, and the rest stays unread.
   */
  digestFile(path: string, textLimit: number, maxBytes: number, access?: 'no-follow'): Promise<CliResult<FileDigest | null>>;
  /**
   * Read a file as text. It reads at most `maxBytes` plus one byte: a larger file is an error, and the rest stays unread. The
   * decode is `lenient` when the call names none.
   */
  readTextLimited(path: string, maxBytes: number, decode?: TextDecode): Promise<CliResult<string>>;
  writeText(path: string, text: string): Promise<CliResult<void>>;
  /**
   * Create a file that does not exist, with `mode`, and write the text. The value is true when this call created the
   * file, and false when the path exists already (a link counts, and it is not followed). Then nothing changes. When the
   * write fails after the create, the call removes the file that it created and returns the error. With `sync`,
   * the file is synced before it closes. A sync error is handled like a write error.
   */
  writeTextExclusive(path: string, text: string, mode: number, sync?: true): Promise<CliResult<boolean>>;
  /** Sync a plain directory. A file system that does not support directory sync is not an error. */
  syncDirectory(path: string): Promise<CliResult<void>>;
  /**
   * Write the text to a temporary file in the same folder, then rename it over the target.
   * A reader sees the old text or the new text, never a part. A failure leaves the target as it was.
   * The file gets `mode` when it is given. Else it keeps the mode of the file it replaces.
   * `within` is the folder that the caller means. The write is refused, and nothing changes, when the last part of the
   * path is a link (also a link whose target does not exist), or when the real path of the file is not inside the real
   * path of `within`. A link in `within` itself, or above it, is no reason to refuse.
   */
  writeTextAtomic(path: string, text: string, within: string, mode?: number): Promise<CliResult<void>>;
  /** The kind of the path, or null when it does not exist. */
  stat(path: string): Promise<CliResult<PathKind | null>>;
  /**
   * The kind of the path itself, or null when it does not exist. A link as the last part of the path is a `link`, also when
   * its target is missing. A link in a folder above the path is followed.
   */
  lstat(path: string): Promise<CliResult<LinkKind | null>>;
  /** The kind, the owner and the permission bits of the path, or null when it does not exist. */
  statInfo(path: string): Promise<CliResult<PathInfo | null>>;
  /**
   * The facts of the path itself, or null when it does not exist. A link as the last part of the path is `{ kind: 'link' }`, also when
   * its target is missing, and it is not followed. A link in a folder above the path is followed.
   */
  lstatInfo(path: string): Promise<CliResult<LinkInfo | null>>;
  /**
   * Open the file once, and check it on the open handle. The open follows no link and waits for no pipe, so a pipe at the path
   * does not hold the call. The checks use the facts of the handle: regular file, owner and mode unless `access` is `content`,
   * then size (`maxBytes`). A file that passes
   * is read from the same handle, at most `maxBytes` plus one byte, and the handle is closed on every path. A path that changes
   * after the open can change none of the checks, and none of the bytes. A link at the path is `link`, and a path that does not
   * exist is `absent`. A failure to open the file or to look at the handle is a failure; a failure of the read is `unreadable`.
   */
  openChecked(path: string, request: CheckedOpenRequest): Promise<CliResult<CheckedOpen>>;
  /** Always-on file cores for the record path. An adapter without these methods cannot use the guard store. */
  openCheckedCore?: Fs['openChecked'] | undefined;
  writeTextAtomicCore?: Fs['writeTextAtomic'] | undefined;
  /** Set the permission bits of a file or a folder that exists. */
  chmod(path: string, mode: number): Promise<CliResult<void>>;
  /** The path with every link resolved. The path must exist. */
  realpath(path: string): Promise<CliResult<string>>;
  /** Create the folder and its parents. A folder that this call creates gets `mode` when it is given. */
  mkdir(path: string, mode?: number): Promise<CliResult<void>>;
  /**
   * Create one folder and no parent. A parent that is not there is an error (ENOENT). A folder that exists already is not an
   * error, but a file or a link at the path is. The folder gets `mode` when it is given.
   */
  mkdirOne(path: string, mode?: number): Promise<CliResult<void>>;
  /** The sorted names inside a folder. */
  list(path: string): Promise<CliResult<readonly string[]>>;
  /**
   * At most `limit` names inside a folder, in the order the system gives them. The rest of a larger folder stays unread, so a
   * folder with a very large count of names costs the same as one with `limit` names. The limit is a whole number, 0 or more.
   */
  listLimited(path: string, limit: number): Promise<CliResult<readonly string[]>>;
  rename(from: string, to: string): Promise<CliResult<void>>;
  /** Remove a file or a folder tree. A missing path is not an error. */
  remove(path: string): Promise<CliResult<void>>;
  /** Remove a file, or a link without its target. A folder at the path is an error and stays. A missing path is not an error. */
  removeFile(path: string): Promise<CliResult<void>>;
  /** Remove a folder that holds nothing. A folder with content is an error. A missing path is not an error. */
  removeEmptyDir(path: string): Promise<CliResult<void>>;
  /**
   * Copy a file or a folder tree. Paths in `skip` are not copied. A link to a file as `from` is copied as a regular
   * file with the content of its target. Any other link is an error.
   */
  copyTree(from: string, to: string, skip: readonly string[]): Promise<CliResult<void>>;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /** Use the repository of the named folder. If set, use this index file. */
  readonly stateRepo?: { readonly indexFile?: string };
  /**
   * Run the program with the environment of this process as it is. By default the locale is C and git asks no question,
   * so that the output is the same everywhere. A program that starts other programs, such as the tmux server,
   * would pass that environment on to them.
   */
  readonly inheritEnv?: boolean;
  /** Set the time zone to UTC in the child process only. */
  readonly utc?: true;
  /**
   * The text for the standard input of the program. It is written as UTF-8, and then the input ends. A program that
   * ends before it reads all of the text is no error. The time limit applies as before. By default the program gets no text.
   */
  readonly input?: string;
  /**
   * True to start the program as the leader of a new process group with no terminal, and to stop every process of that
   * group when the time limit passes. A shell command with a pipe or a list starts more processes than the shell, and a
   * stop of the shell alone leaves them running. The run also stops its wait for the output at the limit. If the first
   * process does not end after the stop, the run ends a short time later with the failure of the stop. Not on Windows.
   */
  readonly processGroup?: boolean;
  /**
   * With `processGroup`: when this signal aborts, the run stops every process of the group at once and ends as it does at
   * the time limit. A signal that has aborted already starts no program. A run with no `processGroup` ignores the signal.
   */
  readonly signal?: AbortSignal;
}

export interface RunOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Platform {
  readonly os: string;
  readonly nodeVersion: string;
}

export interface FetchStatus {
  readonly status: number;
}

/** The longest answer that `prompt` returns. A longer line is cut. */
export const MAX_ANSWER_CHARS = 200;

/** The answers that mean yes to a question of a command. Any other answer, and an empty one, means no. */
export const ACCEPT_ANSWER = /^y(?:es)?$/i;

/**
 * The signals that this process gets. A signal that has a handler no longer ends the process: the code that installs a
 * handler must remove it when it has no more need of it.
 */
export interface SignalSource {
  on(signal: NodeJS.Signals, handler: () => void): unknown;
  off(signal: NodeJS.Signals, handler: () => void): unknown;
}

/** How `runAttached` runs a program. Every part is optional, and a call with no options runs the program as a plain child. */
export interface AttachedOptions {
  /** The working folder of the child. The default is the working folder of this process. */
  readonly cwd?: string;
  /**
   * True to hold the run: the program is the leader of a new process group, it gets no standard input, and this process
   * forwards INT, TERM and HUP to that group only (no other process gets them). The forward handlers stay until the run ends.
   */
  readonly held?: true;
  /** With `held`: when the program runs this long, the run stops its group with TERM, then with KILL after `killGraceMs`. */
  readonly maxMs?: number;
  /** With `held` and `maxMs`: the wait between TERM and KILL, in milliseconds. By default a short wait of 200 ms. */
  readonly killGraceMs?: number;
  /** Variables for the environment of the program, on top of the environment of this process. This process keeps its own. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

/**
 * How a run of `runAttached` ended. A caller reads the kind and the fields, and never the text of a message.
 * `code`: the program ended with this exit code. `signal`: a signal ended the program (`number` is the number of the signal).
 * `limit`: the run stopped the program at `AttachedOptions.maxMs`. `spawn`: the program did not start, and `code` is the code of
 * the error, for example ENOENT.
 */
export type AttachedEnd =
  | { readonly kind: 'code'; readonly code: number }
  | { readonly kind: 'signal'; readonly signal: NodeJS.Signals; readonly number: number }
  | { readonly kind: 'limit' }
  | { readonly kind: 'spawn'; readonly code: string };

export interface Deps {
  readonly fs: Fs;
  /** Run a program. It never uses a shell. A non-zero exit code is not an error. */
  run(command: string, args: readonly string[], options?: RunOptions): Promise<CliResult<RunOutput>>;
  /**
   * Run a program with the terminal of this process: it reads the keys and draws on the screen.
   * It never uses a shell. The call never fails: the value tells how the run ended.
   */
  runAttached(command: string, args: readonly string[], options?: AttachedOptions): Promise<AttachedEnd>;
  /** True when a person types at this process. */
  readonly stdinIsTTY: boolean;
  /** True when a person reads the output of this process on a terminal. */
  readonly stdoutIsTTY: boolean;
  /**
   * True when stdout is a terminal now. Each call asks the system again, so a program that runs for a long time sees the change when
   * its terminal goes. `stdoutIsTTY` is the value at the start and never changes.
   */
  stdoutIsTerminal(): boolean;
  /** The width of the prompt terminal now. Null unless stdin and stderr use the same terminal. */
  promptTerminal(): { readonly columns: number } | null;
  /** Width of the stdout terminal, or null when there is no measured width. */
  stdoutColumns(): number | null;
  /**
   * The id of the parent process of this process, as the system gives it now. A process whose parent has ended gets a new parent, so
   * the id changes: a long program that runs under a pane or a shell uses this to see that its owner has gone.
   */
  parentPid(): number;
  /**
   * Write the text to stdout, and wait until the system has taken it. A write that fails (EPIPE for a pipe whose reader has gone, EIO
   * for a terminal that has gone) is a failure that names the code. A text of zero length makes no system call, so it can not show
   * that the reader has gone.
   */
  writeStdout(text: string): Promise<CliResult<void>>;
  /**
   * Read the standard input of this process to its end, as UTF-8 text. It reads at most `maxBytes` plus one byte: an input
   * of more than `maxBytes` bytes is an error, and the rest stays unread. An input that is not whole after a fixed time
   * limit is an error too: a pipe that stays open and sends nothing does not hold the program. When a person types at
   * the input, the value is empty text at once, and nothing is read.
   */
  readStdin(maxBytes: number): Promise<CliResult<string>>;
  /** Ask one question and read one line of the answer, at most `MAX_ANSWER_CHARS` characters. The question goes to stderr. */
  prompt(question: string): Promise<CliResult<string>>;
  /**
   * Print one warning line to stderr at once. A command uses it for a warning that must show before the command acts,
   * for example before a session starts. A warning that can wait goes into the output of the command.
   */
  warn(message: string): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signals: SignalSource;
  /**
   * Ask the process with this pid to end: send it the TERM signal, and no other signal. The value is `sent`, or `gone` when no
   * process has this pid. The call refuses a pid that is not a whole number above 1, and the pid of this process: it sends
   * nothing for them, so it never reaches a process group or every process.
   */
  terminate(pid: number): CliResult<'sent' | 'gone'>;
  /**
   * True when a process with this pid exists. A process of another user exists too. A process that has ended and waits only for its
   * parent to collect its exit status (a zombie) has ended: it counts as not running, when the system says so. A process whose state
   * can not be read counts as running. The same refusals as `terminate`.
   */
  isRunning(pid: number): CliResult<boolean>;
  /**
   * `bytes` random bytes from the system source, as lower case hex text with two characters for each byte. The call refuses a
   * count that is not a whole number from 1 to 64.
   */
  randomHex(bytes: number): CliResult<string>;
  /** One GET request with a time limit. Any HTTP answer is a success. */
  fetch(url: string, timeoutMs: number): Promise<CliResult<FetchStatus>>;
  now(): Date;
  /** Wait for `ms` milliseconds. An abort cancels the timer and ends the wait without an error. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  readonly platform: Platform;
  readonly cwd: string;
  readonly pid: number;
  /**
   * The two words that start this program again: the node program (`process.execPath`) and the real path of the script
   * (`process.argv[1]` with every link resolved). Both are absolute, so a command built from them never uses PATH.
   * The list is empty when the path of the script is not known, and a caller that needs the program must then stop.
   */
  readonly programArgv: readonly string[];
  /** The id of the user that runs this process, or null on a platform that has no user ids. */
  readonly uid: number | null;
  /**
   * The effective guard values of this command line and the node home that they belong to. `runCli` gives each command that finds
   * its home with the home flag, and the hook route, its own pre-read. Every other command, and every test deps, has every guard on.
   * A code site reads a value with `guardOn`.
   */
  readonly guards: GuardSource;
}

/** A copy of the deps with this guard source. */
export const withGuards = <T extends Deps>(deps: T, guards: GuardSource): T => ({ ...deps, guards });
