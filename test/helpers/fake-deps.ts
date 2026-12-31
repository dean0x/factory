import { EventEmitter } from 'node:events';
import { posix } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { failure, type CliResult } from '../../src/cli/errors.js';
import { checkedFaultOf } from '../../src/core/node-deps.js';
import type { AttachedEnd, AttachedOptions, Deps, FetchStatus, Fs, PathKind, RunOptions, RunOutput } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { dirs, env, files as fileNames, homeIndex, maxDisplayWidth, privateFile, program, stateKeys } from '../../src/names.js';
import { STATE_SCHEMA_VERSION } from '../../src/state/schema.js';

export interface RunCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  /** True when the caller asked for the environment of the process as it is. */
  readonly inheritEnv?: boolean;
  /** A child that ignores the parent's Git repository variables. */
  readonly stateRepo?: RunOptions['stateRepo'];
  /** True when the caller asked for the UTC time zone. */
  readonly utc?: true;
  /** The time limit that the caller asked for. */
  readonly timeoutMs?: number;
  /** The text that the caller gave to the standard input of the program. */
  readonly input?: string;
  /** True when the caller asked to run the program in its own process group. */
  readonly processGroup?: boolean;
  /** The signal that stops the program when it aborts. */
  readonly signal?: AbortSignal;
}

export type RunHandler = (call: RunCall) => CliResult<RunOutput>;
export type FetchHandler = (url: string) => CliResult<FetchStatus>;

export type PromptHandler = (question: string) => CliResult<string>;
/** One run with the terminal. `options` is what the caller gave, and it is absent when the call gave none. */
export interface AttachedCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: AttachedOptions;
}

export type AttachedHandler = (call: AttachedCall) => AttachedEnd;

export interface FakeOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nodeVersion?: string;
  /** The value of `process.platform`. Default: linux. */
  readonly os?: string;
  readonly run?: RunHandler;
  readonly fetch?: FetchHandler;
  readonly now?: Date;
  readonly pid?: number;
  /** The node program and the real path of the script. Default: `FAKE_PROGRAM_ARGV`. */
  readonly programArgv?: readonly string[];
  /** A person types at the process. Default: false. */
  readonly stdinIsTTY?: boolean;
  /** A person reads the output on a terminal. Default: false. It is the start value of `stdoutIsTerminal`, and `setStdoutTerminal` changes that one. */
  readonly stdoutIsTTY?: boolean;
  /** The id of the parent process at the start. Default: 500. `setParentPid` changes it. */
  readonly parentPid?: number;
  /** The text on the standard input, as `readStdin` reads it. A terminal gives no text. Default: empty. */
  readonly stdin?: string;
  /** The answer to a question. Default: no answer. */
  readonly prompt?: PromptHandler;
  /** How a program that uses the terminal ends. Default: exit code 0. */
  readonly runAttached?: AttachedHandler;
  /** Links: a path under a key resolves to the same path under the value. `lstat` gives `link` for a key itself. */
  readonly links?: Readonly<Record<string, string>>;
  /**
   * After a TERM, a process still runs for this many checks of `isRunning`, and then it ends. Default: 0, so the first check
   * finds it ended. Infinity: it never ends.
   */
  readonly termEndsAfterChecks?: number;
  /** The text of a failure of `terminate`, for example for a process of another user. Default: the call works. */
  readonly terminateFails?: string;
}

/** The count of bytes that the fake `randomHex` accepts at most, as the real call does. */
const MAX_RANDOM_BYTES = 64;

export interface FakeDeps extends Deps {
  readonly files: Map<string, string>;
  readonly dirs: Set<string>;
  readonly calls: RunCall[];
  /** The programs that ran with the terminal, in order, with the options of each call. */
  readonly attached: AttachedCall[];
  /** The questions that were asked, in order. */
  readonly prompts: string[];
  /** The warnings that were printed at once, before the command returned, in order. */
  readonly warned: string[];
  /** The plain lines that were printed at once, in order. */
  readonly noted: string[];
  readonly fetched: string[];
  /** The paths of the atomic writes, in order. */
  readonly atomicWrites: string[];
  /** The paths of the writes, atomic or exclusive, that asked for a flush to the disk, in order. */
  readonly syncedWrites: string[];
  /** The folders that `syncDirectory` flushed, in order. */
  readonly syncedFolders: string[];
  /**
   * The mode that a write or a folder was created with, or that a chmod set, by path. A path with no mode is not in
   * the map, and `statInfo` then gives 0o600 for a file and 0o700 for a folder.
   */
  readonly modes: Map<string, number>;
  /** The time of the last write of a file, in milliseconds, by path. A file that is not in the map changed just now. */
  readonly mtimes: Map<string, number>;
  /**
   * The paths whose bytes are not UTF-8. The text in `files` is what a lenient read gives (it holds U+FFFD for the bad bytes), and a
   * read with the `fatal` decode fails for the path.
   */
  readonly invalidUtf8: Set<string>;
  /** The waits of `sleep`, in order. */
  readonly sleeps: number[];
  /** The texts that `writeStdout` took, in order. */
  readonly written: string[];
  /** Change the parent process id that `parentPid` gives from now on. */
  setParentPid(pid: number): void;
  /** Change the value that `stdoutIsTerminal` gives from now on. */
  setStdoutTerminal(value: boolean): void;
  /** The pids that `terminate` got, in order. The fake sends no signal to a real process. The call has no other signal. */
  readonly terminated: number[];
  /** The pids that `isRunning` got, in order. */
  readonly checked: number[];
  /** The texts that `randomHex` gave, in order. The first is 1, the next is 2, and so on, as hex text of the asked length. */
  readonly randomTexts: string[];
  /** The signals of the process. A test sends a signal with `emit`, and counts the handlers with `listenerCount`. */
  readonly signals: EventEmitter;
  /** Move the clock on by `ms` milliseconds. `sleep` does the same. */
  advance(ms: number): void;
  seed(path: string, text: string): void;
  /** Write new text to an existing file without a new inode. */
  rewrite(path: string, text: string): void;
  seedDir(path: string): void;
}

export const exited = (exitCode: number, stdout = '', stderr = ''): CliResult<RunOutput> =>
  ok({ exitCode, stdout, stderr });

export const missingProgram = (command: string): CliResult<RunOutput> =>
  failure(`cannot run ${command}: ENOENT`);

/** The program path of a fake process: the node program and the script, both absolute. */
export const FAKE_PROGRAM_ARGV: readonly string[] = ['/opt/fake/bin/node', '/opt/fake/lib/program/cli.js'];

const DEFAULT_NOW = new Date('2030-01-02T03:04:05.678Z');
const DEFAULT_PARENT_PID = 500;
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

const enoent = (action: string, path: string): CliResult<never> =>
  failure(`cannot ${action} ${path}: ENOENT`);

export const createFakeDeps = (options: FakeOptions = {}): FakeDeps => {
  const files = new Map<string, string>();
  const dirs = new Set<string>(['/']);
  const calls: RunCall[] = [];
  const attached: AttachedCall[] = [];
  const prompts: string[] = [];
  const warned: string[] = [];
  const noted: string[] = [];
  const fetched: string[] = [];
  const atomicWrites: string[] = [];
  const syncedWrites: string[] = [];
  const syncedFolders: string[] = [];
  const modes = new Map<string, number>();
  const mtimes = new Map<string, number>();
  const inodes = new Map<string, number>();
  let nextInode = 1;
  const invalidUtf8 = new Set<string>();
  const sleeps: number[] = [];
  const written: string[] = [];
  let parentPid = options.parentPid ?? DEFAULT_PARENT_PID;
  let stdoutTerminal = options.stdoutIsTTY ?? false;
  const terminated: number[] = [];
  const checked: number[] = [];
  const randomTexts: string[] = [];
  /** A pid that got a TERM, with the number of checks that still find it running. A pid that ended is removed. */
  const checksLeft = new Map<number, number>();
  const ended = new Set<number>();
  let clock = (options.now ?? DEFAULT_NOW).getTime();
  const waits = new Map<() => void, number>();
  const advance = (ms: number): void => {
    clock += ms;
    for (const [finish, due] of waits) if (due <= clock) finish();
  };
  const inodeOf = (path: string): number => {
    const ino = inodes.get(path) ?? nextInode++;
    inodes.set(path, ino);
    return ino;
  };
  const setFile = (path: string, text: string, ino = nextInode++): void => {
    files.set(path, text);
    inodes.set(path, ino);
    mtimes.set(path, clock);
  };

  const ancestors = (path: string): string[] => {
    const found: string[] = [];
    for (let current = posix.dirname(path); current !== '/' && current !== '.'; current = posix.dirname(current)) {
      found.push(current);
    }
    return found;
  };
  const addDir = (path: string): void => {
    dirs.add(path);
    for (const parent of ancestors(path)) dirs.add(parent);
  };
  const under = (root: string, path: string): boolean => path === root || path.startsWith(`${root}/`);
  const kindOf = (path: string): PathKind | null => (files.has(path) ? 'file' : dirs.has(path) ? 'dir' : null);
  const realOf = (path: string): string => {
    const link = Object.entries(options.links ?? {}).find(([from]) => under(from, path));
    return link === undefined ? path : link[1] + path.slice(link[0].length);
  };
  const isLink = (path: string): boolean => Object.hasOwn(options.links ?? {}, path);
  /** The entry that a path leads to: the path itself when a test seeds it, else the same path behind its link. */
  const at = (path: string): string => (kindOf(path) === null ? realOf(path) : path);
  /** The entry that a write makes or replaces. A link that leads to nothing is replaced, as in the real write. */
  const writeAt = (path: string): string => (isLink(path) && kindOf(at(path)) === null ? path : at(path));
  const treeKeys = (root: string): { files: string[]; dirs: string[] } => ({
    files: [...files.keys()].filter((key) => under(root, key)),
    dirs: [...dirs].filter((key) => under(root, key)),
  });

  const fake: FakeDeps = {
    files,
    dirs,
    calls,
    attached,
    prompts,
    warned,
    noted,
    fetched,
    atomicWrites,
    syncedWrites,
    syncedFolders,
    modes,
    mtimes,
    invalidUtf8,
    sleeps,
    written,
    setParentPid: (pid) => {
      parentPid = pid;
    },
    setStdoutTerminal: (value) => {
      stdoutTerminal = value;
    },
    terminated,
    checked,
    randomTexts,
    randomHex: (bytes) => {
      if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_RANDOM_BYTES) return failure(`cannot make random text for ${bytes} bytes`);
      const text = (randomTexts.length + 1).toString(16).padStart(bytes * 2, '0').slice(-bytes * 2);
      randomTexts.push(text);
      return ok(text);
    },
    signals: new EventEmitter(),
    terminate: (pid) => {
      terminated.push(pid);
      if (options.terminateFails !== undefined) return failure(`cannot signal the process ${pid}: ${options.terminateFails}`);
      if (ended.has(pid)) return ok('gone');
      checksLeft.set(pid, options.termEndsAfterChecks ?? 0);
      return ok('sent');
    },
    isRunning: (pid) => {
      checked.push(pid);
      const left = checksLeft.get(pid);
      if (left === undefined) return ok(!ended.has(pid));
      if (left > 0) {
        checksLeft.set(pid, left - 1);
        return ok(true);
      }
      checksLeft.delete(pid);
      ended.add(pid);
      return ok(false);
    },
    advance,
    seed: (path, text) => {
      addDir(posix.dirname(path));
      setFile(path, text);
    },
    rewrite: (path, text) => {
      if (!files.has(path)) throw new Error(`Expected a file at ${path}`);
      setFile(path, text, inodeOf(path));
      invalidUtf8.delete(path);
    },
    seedDir: (path) => addDir(path),
    fs: {
      readText: async (path) => {
        const text = files.get(at(path));
        return text === undefined ? enoent('read', path) : ok(text);
      },
      readTextLimited: async (path, maxBytes, decode = 'lenient') => {
        const text = files.get(at(path));
        if (text === undefined) return enoent('read', path);
        if (Buffer.byteLength(text, 'utf8') > maxBytes) return failure(`cannot read ${path}: larger than ${maxBytes} bytes`);
        // The fake keeps decoded text, so the paths in `invalidUtf8` stand for bytes that only a lenient decode can read.
        return decode === 'fatal' && invalidUtf8.has(at(path)) ? failure(`cannot read ${path}: the bytes are not valid UTF-8`) : ok(text);
      },
      readTail: async (path, maxBytes) => {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
          return failure(`cannot read ${path}: the cap ${maxBytes} is not a whole number, 0 or more`);
        }
        const checked = await fake.fs.openChecked(path, { maxBytes: null });
        if (!checked.ok) return checked;
        if (checked.value.state === 'absent') return ok(null);
        if (checked.value.state !== 'opened') return failure(`cannot read ${path}: ${checked.value.state}`);
        const bytes = Buffer.from(files.get(at(path)) ?? '');
        const start = Math.max(0, bytes.length - maxBytes);
        return ok({ text: bytes.subarray(start).toString('utf8'), cut: start > 0 });
      },
      appendLine: async (path, line) => {
        const target = at(path);
        if (!dirs.has(posix.dirname(target))) return enoent('open', path);
        if (dirs.has(target)) return failure(`cannot open ${path}: EISDIR`);
        const before = files.get(target);
        setFile(target, `${before ?? ''}${line}\n`, before === undefined ? undefined : inodeOf(target));
        if (before === undefined) modes.set(target, PRIVATE_FILE_MODE);
        return ok(undefined);
      },
      writeText: async (path, text) => {
        if (!dirs.has(posix.dirname(path))) return enoent('write', path);
        setFile(path, text);
        return ok(undefined);
      },
      writeTextExclusive: async (path, text, mode, sync) => {
        const target = at(path);
        // A file, a folder and a link at the path all count as existing.
        if (kindOf(target) !== null || isLink(path)) return ok(false);
        if (!dirs.has(posix.dirname(target))) return enoent('write', path);
        if (sync === true) syncedWrites.push(path);
        setFile(target, text);
        modes.set(target, mode);
        return ok(true);
      },
      syncFile: async (path) => (files.has(at(path)) ? ok(undefined) : enoent('sync', path)),
      syncDirectory: async (path) => {
        if (files.has(at(path))) return failure(`cannot sync ${path}: ENOTDIR`);
        if (!dirs.has(at(path))) return enoent('sync', path);
        syncedFolders.push(path);
        return ok(undefined);
      },
      writeTextAtomic: async (path, text, mode, sync) => {
        const target = writeAt(path);
        if (!dirs.has(posix.dirname(target))) return enoent('write', path);
        if (dirs.has(target)) return failure(`cannot write ${path}: EISDIR`);
        atomicWrites.push(path);
        if (sync === true) syncedWrites.push(path);
        setFile(target, text);
        if (mode !== undefined) modes.set(target, mode);
        return ok(undefined);
      },
      stat: async (path) => ok(kindOf(at(path))),
      lstat: async (path) => ok(isLink(path) ? 'link' : kindOf(at(path))),
      statInfo: async (written) => {
        const path = at(written);
        const kind = kindOf(path);
        if (kind === null) return ok(null);
        return ok({
          kind,
          dev: 1,
          ino: inodeOf(path),
          mode: modes.get(path) ?? (kind === 'dir' ? PRIVATE_DIR_MODE : PRIVATE_FILE_MODE),
          mtimeMs: mtimes.get(path) ?? clock,
          size: Buffer.byteLength(files.get(path) ?? '', 'utf8'),
        });
      },
      openChecked: async (path, request) => {
        const { maxBytes } = request;
        if (maxBytes !== null && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
          return failure(`cannot read ${path}: the cap ${maxBytes} is not a whole number, 0 or more`);
        }
        const found = await fake.fs.statInfo(path);
        if (!found.ok) return found;
        const info = found.value;
        if (info === null) return ok({ state: 'absent' });
        const fault = checkedFaultOf(request, info);
        if (fault !== null) return ok({ state: 'refused', fault, info, bytes: 0 });
        if (maxBytes === null) return ok({ state: 'opened', info, text: null, bytes: 0 });
        // The fake keeps decoded text, so the paths in `invalidUtf8` stand for bytes that only a lenient decode can read.
        if (request.decode === 'fatal' && invalidUtf8.has(at(path))) return ok({ state: 'unreadable', info, bytes: info.size });
        return ok({ state: 'opened', info, text: files.get(at(path)) ?? '', bytes: info.size });
      },
      chmod: async (path, mode) => {
        if (kindOf(path) === null) return enoent('change the mode of', path);
        modes.set(path, mode);
        return ok(undefined);
      },
      realpath: async (path) => {
        if (kindOf(at(path)) === null) return enoent('resolve', path);
        return ok(realOf(path));
      },
      mkdir: async (path, mode) => {
        const target = at(path);
        if (files.has(target)) return failure(`cannot create ${path}: EEXIST`);
        if (ancestors(target).some((parent) => files.has(parent))) return failure(`cannot create ${path}: ENOTDIR`);
        if (mode !== undefined && !dirs.has(target)) modes.set(target, mode);
        addDir(target);
        return ok(undefined);
      },
      mkdirOne: async (path, mode) => {
        const target = at(path);
        // A folder there is no error. A file is.
        if (dirs.has(target)) return ok(undefined);
        if (files.has(target) || isLink(path)) return failure(`cannot create ${path}: EEXIST`);
        if (!dirs.has(posix.dirname(target))) return enoent('create', path);
        dirs.add(target);
        if (mode !== undefined) modes.set(target, mode);
        return ok(undefined);
      },
      list: async (written) => {
        const path = at(written);
        if (!dirs.has(path)) return enoent('list', path);
        const names = new Set<string>();
        for (const key of [...files.keys(), ...dirs]) {
          if (key !== path && posix.dirname(key) === path) names.add(posix.basename(key));
        }
        return ok([...names].sort());
      },
      listLimited: async (path, limit) => {
        if (!Number.isInteger(limit) || limit < 0) return failure(`cannot list ${path}: the limit ${limit} is not a whole number, 0 or more`);
        const names = await fake.fs.list(path);
        return names.ok ? ok(names.value.slice(0, limit)) : names;
      },
      rename: async (from, to) => {
        if (kindOf(from) === null) return enoent('rename', from);
        if (dirs.has(to) && treeKeys(to).files.length > 0) return failure(`cannot rename ${from}: ENOTEMPTY`);
        const tree = treeKeys(from);
        for (const key of tree.files) {
          const text = files.get(key) ?? '';
          files.delete(key);
          files.set(to + key.slice(from.length), text);
        }
        for (const key of tree.dirs) {
          dirs.delete(key);
          addDir(to + key.slice(from.length));
        }
        // File facts follow a move, as they do in the real file system.
        for (const facts of [modes, mtimes, inodes]) {
          for (const [key, value] of [...facts.entries()].filter(([key]) => under(from, key))) {
            facts.delete(key);
            facts.set(to + key.slice(from.length), value);
          }
        }
        for (const key of [...invalidUtf8].filter((key) => under(from, key))) {
          invalidUtf8.delete(key);
          invalidUtf8.add(to + key.slice(from.length));
        }
        return ok(undefined);
      },
      remove: async (path) => {
        const tree = treeKeys(path);
        for (const key of tree.files) files.delete(key);
        for (const key of tree.dirs) dirs.delete(key);
        return ok(undefined);
      },
      removeFile: async (path) => {
        // As the real call: a folder stays, with all it holds.
        if (dirs.has(path)) return failure(`cannot remove ${path}: ERR_FS_EISDIR`);
        files.delete(path);
        return ok(undefined);
      },
      removeEmptyDir: async (path) => {
        if (kindOf(path) === null) return ok(undefined);
        if (files.has(path)) return failure(`cannot remove ${path}: ENOTDIR`);
        const tree = treeKeys(path);
        if (tree.files.length > 0 || tree.dirs.length > 1) return failure(`cannot remove ${path}: ENOTEMPTY`);
        dirs.delete(path);
        return ok(undefined);
      },
      copyTree: async (written, to, skip) => {
        const from = at(written);
        if (kindOf(from) === null) return enoent('copy', written);
        const skipped = (key: string): boolean => skip.some((root) => under(root, key));
        const tree = treeKeys(from);
        addDir(to);
        for (const key of tree.dirs) if (!skipped(key)) addDir(to + key.slice(from.length));
        for (const key of tree.files) {
          if (!skipped(key)) setFile(to + key.slice(from.length), files.get(key) ?? '');
        }
        return ok(undefined);
      },
    },
    run: async (command: string, args: readonly string[], runOptions?: RunOptions) => {
      const call: RunCall = {
        command,
        args,
        cwd: runOptions?.cwd,
        inheritEnv: runOptions?.inheritEnv === true,
        ...(runOptions?.stateRepo === undefined ? {} : { stateRepo: runOptions.stateRepo }),
        ...(runOptions?.utc === undefined ? {} : { utc: runOptions.utc }),
        ...(runOptions?.timeoutMs === undefined ? {} : { timeoutMs: runOptions.timeoutMs }),
        ...(runOptions?.input === undefined ? {} : { input: runOptions.input }),
        ...(runOptions?.processGroup === undefined ? {} : { processGroup: runOptions.processGroup }),
        ...(runOptions?.signal === undefined ? {} : { signal: runOptions.signal }),
      };
      calls.push(call);
      const result = (options.run ?? (() => missingProgram(command)))(call);
      // As real git does: `git init` makes the folder `.git` in the folder.
      if (command === 'git' && args[0] === '-C' && args[2] === 'init' && result.ok && result.value.exitCode === 0) {
        addDir(posix.join(args[1] ?? '', '.git'));
      }
      return result;
    },
    runAttached: async (command: string, args: readonly string[], attachedOptions?: AttachedOptions) => {
      const call: AttachedCall = { command, args, ...(attachedOptions === undefined ? {} : { options: attachedOptions }) };
      attached.push(call);
      return (options.runAttached ?? (() => ({ kind: 'code', code: 0 })))(call);
    },
    stdinIsTTY: options.stdinIsTTY ?? false,
    stdoutIsTTY: options.stdoutIsTTY ?? false,
    stdoutIsTerminal: () => stdoutTerminal,
    stdoutColumns: () => options.stdoutIsTTY === true ? maxDisplayWidth : null,
    parentPid: () => parentPid,
    writeStdout: async (text) => {
      written.push(text);
      return ok(undefined);
    },
    readStdin: async (maxBytes) => {
      // The same results as the real read: a terminal gives empty text, and an input over the limit is an error.
      if (options.stdinIsTTY === true) return ok('');
      const text = options.stdin ?? '';
      return Buffer.byteLength(text, 'utf8') > maxBytes ? failure(`cannot read stdin: larger than ${maxBytes} bytes`) : ok(text);
    },
    prompt: async (question: string) => {
      prompts.push(question);
      return (options.prompt ?? (() => failure('no answer was given')))(question);
    },
    warn: (message: string) => {
      warned.push(message);
    },
    note: (message: string) => {
      noted.push(message);
    },
    env: options.env ?? {},
    fetch: async (url) => {
      fetched.push(url);
      return (options.fetch ?? (() => failure('no answer')))(url);
    },
    now: () => new Date(clock),
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      if (signal !== undefined) {
        if (signal.aborted) return;
        return new Promise<void>((resolve) => {
          const finish = (): void => {
            waits.delete(finish);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          waits.set(finish, clock + ms);
          signal.addEventListener('abort', finish, { once: true });
        });
      }
      advance(ms);
      // Other work that waits runs before this wait ends, as it does with a real wait.
      await yieldTurn();
    },
    platform: { os: options.os ?? 'linux', nodeVersion: options.nodeVersion ?? 'v22.1.0' },
    cwd: options.cwd ?? '/work',
    pid: options.pid ?? 4242,
    programArgv: options.programArgv ?? FAKE_PROGRAM_ARGV,
  };
  fake.seedDir(fake.cwd);
  return fake;
};

/** The file of the factory list for the environment of `deps`: below the state home, else below `.local/state` of HOME. */
const factoryListOf = (deps: FakeDeps): string => {
  const stateHome = deps.env[env.stateHome];
  if (stateHome !== undefined && posix.isAbsolute(stateHome)) return posix.join(stateHome, program, fileNames.homeIndex);
  const userHome = deps.env[env.userHome];
  if (userHome !== undefined && posix.isAbsolute(userHome)) {
    return posix.join(userHome, ...privateFile.defaultStateHome, program, fileNames.homeIndex);
  }
  throw new Error(`the deps name no state folder: set ${env.stateHome} or ${env.userHome} in the environment`);
};

/**
 * Register a root the way `init` does: an entry in the factory list (a root that is listed already gets its entry
 * replaced) and the factory marker, unless the marker is there. The environment of the deps must name a state folder.
 */
export const registerRoot = (
  deps: FakeDeps,
  root: string,
  id: string,
  projects: readonly string[] = [],
  origin?: string,
): void => {
  const path = factoryListOf(deps);
  const found = deps.files.get(path);
  const known = found === undefined ? [] : (JSON.parse(found) as { homes: { home: string }[] }).homes;
  const entry = {
    [homeIndex.keys.home]: root,
    [homeIndex.keys.id]: id,
    [homeIndex.keys.projects]: projects,
    ...(origin === undefined ? {} : { [homeIndex.keys.origin]: origin }),
  };
  const homes = [...known.filter((candidate) => candidate.home !== root), entry];
  deps.seed(path, `${JSON.stringify({ [homeIndex.keys.schema]: homeIndex.schema, [homeIndex.keys.homes]: homes }, null, 2)}\n`);
  const marker = posix.join(root, dirs.state, fileNames.nodeState);
  if (!deps.files.has(marker)) {
    deps.seed(marker, `${JSON.stringify({ [stateKeys.schemaVersion]: STATE_SCHEMA_VERSION, [stateKeys.createdWith]: 'test', [stateKeys.blocks]: {} })}\n`);
  }
};

/**
 * A copy of the deps whose file calls report to `seen` first: the name of the call and its first path. The calls run
 * as before. A test uses it to see which paths a command touches, and when.
 */
export const withFsWatch = <T extends Deps>(deps: T, seen: (method: string, path: string) => void): T => {
  const watched = Object.fromEntries(
    Object.entries(deps.fs).map(([method, call]) => [
      method,
      (path: string, ...rest: readonly unknown[]): unknown => {
        seen(method, path);
        return (call as (...args: readonly unknown[]) => unknown)(path, ...rest);
      },
    ]),
  ) as unknown as Fs;
  return { ...deps, fs: watched };
};

/** Stop at a file call without a result or a throw, so no rollback or lock release runs. */
export const runUntilStop = <T>(run: (stop: () => Promise<never>) => Promise<T>): Promise<T | 'stopped'> => {
  let reached = (): void => {};
  const stopped = new Promise<'stopped'>((resolve) => { reached = () => resolve('stopped'); });
  const never = new Promise<never>(() => {});
  return Promise.race([stopped, run(() => { reached(); return never; })]);
};

/**
 * A copy of the deps whose removal of a file fails for the paths that `fails` names, through `remove` and `removeFile`. The lock
 * file of a private file that stays after a saved change is the case: the change is written, and only the removal of the lock file fails.
 */
export const withFailingRemoves = <T extends Deps>(deps: T, fails: (path: string) => boolean, message = 'EBUSY'): T => ({
  ...deps,
  fs: {
    ...deps.fs,
    remove: async (path) => (fails(path) ? failure(`cannot remove ${path}: ${message}`) : deps.fs.remove(path)),
    removeFile: async (path) => (fails(path) ? failure(`cannot remove ${path}: ${message}`) : deps.fs.removeFile(path)),
  },
});

/**
 * A copy of the deps whose writes fail. `fails` gets the path and the number of the write to that path, from 1.
 * The plain write and the atomic write fail in the same way.
 */
export const withFailingWrites = <T extends Deps>(
  deps: T,
  fails: (path: string, attempt: number) => boolean,
  message = 'disk full',
): T => {
  const attempts = new Map<string, number>();
  const failing =
    <V, A extends readonly unknown[]>(write: (path: string, ...rest: A) => Promise<CliResult<V>>) =>
    async (path: string, ...rest: A): Promise<CliResult<V>> => {
      const attempt = (attempts.get(path) ?? 0) + 1;
      attempts.set(path, attempt);
      return fails(path, attempt) ? failure(`cannot write ${path}: ${message}`) : write(path, ...rest);
    };
  return {
    ...deps,
    fs: {
      ...deps.fs,
      writeText: failing(deps.fs.writeText),
      writeTextAtomic: failing(deps.fs.writeTextAtomic),
      writeTextExclusive: failing(deps.fs.writeTextExclusive),
    },
  };
};
