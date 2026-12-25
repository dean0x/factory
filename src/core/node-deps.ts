import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, fstatSync, realpathSync, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { isatty } from 'node:tty';
import { failure, type CliResult } from '../cli/errors.js';
import { renderWarnings } from '../cli/output.js';
import { allGuardsOn } from '../guards/effective.js';
import { hookNames, maxDisplayWidth } from '../names.js';
import { checkedFaultCore, checkedFaultOf } from './access.js';
import { isSameOrInside } from './paths.js';
import { ok } from './result.js';
import {
  MAX_ANSWER_CHARS,
  type AttachedEnd,
  type AttachedOptions,
  type CheckedOpen,
  type CheckedOpenRequest,
  type Deps,
  type FileDigest,
  type Fs,
  type LinkInfo,
  type LinkKind,
  type PathInfo,
  type PathKind,
  type RunOptions,
  type RunOutput,
} from './deps.js';

const DEFAULT_RUN_TIMEOUT_MS = 30_000;
export const MAX_RUN_OUTPUT_BYTES = 1_048_576;
export const OUTPUT_TOO_LARGE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
export const GROUP_OUTPUT_TOO_LARGE = `its output is larger than ${MAX_RUN_OUTPUT_BYTES} bytes`;
export const RUN_NOT_FOUND = 'ENOENT';
export const TIME_LIMIT_SIGNAL = 'SIGTERM';
/** The signal that stops a process group at the time limit. A process can not catch it. */
export const GROUP_STOP_SIGNAL = 'SIGKILL';
/** The value of `process.platform` on native Windows, which has no process groups of this kind. */
const NATIVE_WINDOWS = 'win32';
/** After the stop of a group, the run waits this long for the first process to end. Then the run ends without it. */
const GROUP_STOP_GRACE_MS = 200;
/** The code that Node gives to the error of an abort. A run that is aborted before it starts fails with this code. */
const ABORT_CODE = 'ABORT_ERR';

const errorCode = (cause: unknown): string => {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    return String((cause as { code: unknown }).code);
  }
  return 'error';
};

const guard = async <T>(action: string, path: string, work: () => Promise<T>): Promise<CliResult<T>> => {
  try {
    return ok(await work());
  } catch (cause) {
    return failure(`cannot ${action} ${path}: ${errorCode(cause)}`);
  }
};

/** The mode of a new file that has no mode from the caller and replaces no file. The umask takes bits from it. */
const DEFAULT_FILE_MODE = 0o666;
const TEMPORARY_SUFFIX_BYTES = 8;

/** The bytes of the file, or null when the file holds more than `maxBytes`. At most `maxBytes` plus one byte is read. */
const readBounded = async (path: string, maxBytes: number): Promise<Buffer | null> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { start: 0, end: maxBytes })) {
    const bytes = chunk as Buffer;
    chunks.push(bytes);
    size += bytes.length;
  }
  return size > maxBytes ? null : Buffer.concat(chunks);
};

/**
 * The text of the bytes, or a failure when a byte sequence is not UTF-8. A byte order mark stays in the text (`ignoreBOM`), so the
 * text is the same one that the lenient decode gives for every input that is UTF-8.
 */
const decodeStrict = (path: string, bytes: Buffer): CliResult<string> => {
  try {
    return ok(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return failure(`cannot read ${path}: the bytes are not valid UTF-8`);
  }
};

/**
 * Hash every byte of the file as a stream, or give null when the file holds more than `maxBytes`. At most `maxBytes` plus
 * one byte is read. The bytes stay in memory only while the file is within `textLimit`.
 */
const digestBytes = async (stream: Readable, textLimit: number, maxBytes: number): Promise<FileDigest | null> => {
  const hash = createHash('sha256');
  const kept: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    size += bytes.length;
    if (size <= textLimit) kept.push(bytes);
    else kept.length = 0;
  }
  if (size > maxBytes) return null;
  return { size, sha256: hash.digest('hex'), text: size <= textLimit ? Buffer.concat(kept).toString('utf8') : null };
};

/**
 * The text of the input, or null when it holds more than `maxBytes`. At most `maxBytes` plus one byte is kept, and the
 * rest of an input that is too large stays unread: the stream is closed. When the input is not whole after `timeoutMs`
 * milliseconds, the stream is closed and the read fails with the code ETIMEDOUT. The timer ends with the read.
 */
const readStreamBounded = async (input: Readable, maxBytes: number, timeoutMs: number): Promise<string | null> => {
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => input.destroy(Object.assign(new Error('the input is not whole in time'), { code: 'ETIMEDOUT' })), timeoutMs);
  try {
    for await (const chunk of input) {
      const kept = (chunk as Buffer).subarray(0, maxBytes + 1 - size);
      chunks.push(kept);
      size += kept.length;
      if (size > maxBytes) return null;
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks).toString('utf8');
};

/** True when a person types at the standard input of this process. */
const stdinIsTerminal = (): boolean => process.stdin.isTTY === true;

/** The standard input as text. A terminal gives empty text at once: it has no end, so a read would wait for a person. */
const readStdin = async (maxBytes: number): Promise<CliResult<string>> => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return failure(`cannot read stdin: ${maxBytes} is not a number of bytes`);
  }
  if (stdinIsTerminal()) return ok('');
  const text = await guard('read', 'stdin', () => readStreamBounded(process.stdin, maxBytes, hookNames.stdinTimeoutMs));
  if (!text.ok) return text;
  return text.value === null ? failure(`cannot read stdin: larger than ${maxBytes} bytes`) : ok(text.value);
};

const MAX_COPY_DEPTH = 64;

const unsupported = (code: string): Error => Object.assign(new Error(code), { code });

/** A file, or the root of the copy when it is a link to a file. A link inside a tree is not followed. */
const isCopyableFile = async (from: string, info: Stats, depth: number): Promise<boolean> =>
  info.isFile() || (depth === 0 && info.isSymbolicLink() && (await stat(from)).isFile());

/**
 * Copy a file or a folder tree. The target may be inside the source: the paths in `skip`
 * are left out, and fs.cp would refuse this case. The tree must hold only files and folders.
 * A link to a file as the root is copied as a regular file with the content of its target.
 */
const copyEntry = async (from: string, to: string, skip: readonly string[], depth: number): Promise<void> => {
  if (skip.includes(from)) return;
  if (depth > MAX_COPY_DEPTH) throw unsupported('ETOODEEP');
  const info = await lstat(from);
  if (info.isDirectory()) {
    await mkdir(to, { recursive: true });
    for (const name of await readdir(from)) await copyEntry(join(from, name), join(to, name), skip, depth + 1);
  } else if (await isCopyableFile(from, info, depth)) {
    await copyFile(from, to, constants.COPYFILE_EXCL);
  } else {
    throw unsupported('ENOTSUP');
  }
};

const PERMISSION_BITS = 0o777;

const pathKindOf = (info: { isFile(): boolean; isDirectory(): boolean }): PathKind => {
  if (info.isFile()) return 'file';
  return info.isDirectory() ? 'dir' : 'other';
};

const infoOf = (info: Stats): PathInfo => ({
  kind: pathKindOf(info),
  dev: info.dev,
  ino: info.ino,
  uid: info.uid,
  mode: info.mode & PERMISSION_BITS,
  mtimeMs: info.mtimeMs,
  size: info.size,
});

const statInfo = async (path: string): Promise<CliResult<PathInfo | null>> => {
  try {
    return ok(infoOf(await stat(path)));
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(null) : failure(`cannot stat ${path}: ${errorCode(cause)}`);
  }
};

/** A path that does not exist, or that has a file where a folder should be, has no kind. */
const MISSING_CODES: readonly string[] = ['ENOENT', 'ENOTDIR'];

const lstatInfo = async (path: string): Promise<CliResult<LinkInfo | null>> => {
  try {
    const info = await lstat(path);
    return ok(info.isSymbolicLink() ? { kind: 'link' } : infoOf(info));
  } catch (cause) {
    return MISSING_CODES.includes(errorCode(cause)) ? ok(null) : failure(`cannot stat ${path}: ${errorCode(cause)}`);
  }
};

/**
 * The flags of the open of a file that is checked: read only, no link at the last part of the path (the error is ELOOP), and no wait
 * for a pipe that has no writer. The bytes of a regular file are not changed by the last flag.
 */
const CHECKED_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** The error code of an open that found a link at the last part of the path. */
const LINK_CODE = 'ELOOP';
const READ_CHUNK_BYTES = 65_536;

/** What a read of the open file got: the chunks, the count of their bytes, and whether a read failed. */
interface HandleRead {
  readonly chunks: readonly Buffer[];
  readonly size: number;
  readonly failed: boolean;
}

/**
 * Read from the open file until its end, or until `maxBytes` plus one byte are read. The count of the bytes stays when a read fails.
 * Each step reads at least one byte or stops, so the loop has the fixed bound `maxBytes + 1`.
 */
const readHandleBounded = async (handle: FileHandle, maxBytes: number): Promise<HandleRead> => {
  const chunks: Buffer[] = [];
  let size = 0;
  const limit = maxBytes + 1;
  try {
    while (size < limit) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit - size));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
    return { chunks, size, failed: false };
  } catch {
    return { chunks, size, failed: true };
  }
};

/** Check the open file by its own facts, and read it when it passes and the request has a cap. The handle stays open for the caller. */
const checkOpenFile = async (
  handle: FileHandle, path: string, request: CheckedOpenRequest, faultOf: typeof checkedFaultCore,
): Promise<CheckedOpen> => {
  const info = infoOf(await handle.stat());
  const fault = faultOf(request, info);
  if (fault !== null) return { state: 'refused', fault, info, bytes: 0 };
  if (request.maxBytes === null) return { state: 'opened', info, text: null, bytes: 0 };
  const read = await readHandleBounded(handle, request.maxBytes);
  if (read.size > request.maxBytes) return { state: 'refused', fault: 'size', info, bytes: read.size };
  if (read.failed) return { state: 'unreadable', info, bytes: read.size };
  const bytes = Buffer.concat(read.chunks);
  if (request.decode !== 'fatal') return { state: 'opened', info, text: bytes.toString('utf8'), bytes: read.size };
  const text = decodeStrict(path, bytes);
  return text.ok ? { state: 'opened', info, text: text.value, bytes: read.size } : { state: 'unreadable', info, bytes: read.size };
};

const openCheckedCore = async (
  path: string, request: CheckedOpenRequest, faultOf: typeof checkedFaultCore = checkedFaultCore,
): Promise<CliResult<CheckedOpen>> => {
  const { maxBytes } = request;
  if (maxBytes !== null && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    return failure(`cannot read ${path}: the cap ${maxBytes} is not a whole number, 0 or more`);
  }
  let handle: FileHandle;
  try {
    handle = await open(path, CHECKED_OPEN_FLAGS);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === LINK_CODE) return ok({ state: 'link' });
    return MISSING_CODES.includes(code) ? ok({ state: 'absent' }) : failure(`cannot open ${path}: ${code}`);
  }
  try {
    return ok(await checkOpenFile(handle, path, request, faultOf));
  } catch (cause) {
    return failure(`cannot read ${path}: ${errorCode(cause)}`);
  } finally {
    await handle.close().catch(() => undefined);
  }
};

const openChecked = (path: string, request: CheckedOpenRequest): Promise<CliResult<CheckedOpen>> =>
  openCheckedCore(path, request, checkedFaultOf);

const linkKind = async (path: string): Promise<CliResult<LinkKind | null>> => {
  try {
    const info = await lstat(path);
    return ok(info.isSymbolicLink() ? 'link' : pathKindOf(info));
  } catch (cause) {
    return MISSING_CODES.includes(errorCode(cause)) ? ok(null) : failure(`cannot stat ${path}: ${errorCode(cause)}`);
  }
};

/** The path with its links resolved. */
const resolved = (path: string): Promise<CliResult<string>> => guard('resolve', path, () => realpath(path));

/** The path in the form that is compared: macOS has a file system that ignores the case of letters. */
const comparablePath = (path: string): string => (process.platform === 'darwin' ? path.toLowerCase() : path);

/**
 * The path that an atomic write changes: the real folder of the path with the last name. The write is refused when the
 * last part of the path is a link, also a link whose target does not exist, or when that path is not inside the real
 * path of `within`. The write uses the path that this check returns.
 */
const checkedTargetCore = async (path: string, within: string): Promise<CliResult<string>> => {
  const kind = await linkKind(path);
  if (!kind.ok) return kind;
  if (kind.value === 'link') return failure(`cannot write ${path}: it is a link`);
  const [folder, parent] = [await resolved(within), await resolved(dirname(path))];
  if (!folder.ok) return folder;
  if (!parent.ok) return parent;
  const target = join(parent.value, basename(path));
  if (!isSameOrInside(comparablePath(folder.value), comparablePath(target))) {
    return failure(`cannot write ${path}: it is outside ${within}`);
  }
  return ok(target);
};

const checkedTarget = (path: string, within: string): Promise<CliResult<string>> => checkedTargetCore(path, within);

/**
 * Write beside the target, then rename. The target is never a link, and it is inside the folder that the caller names.
 * The temporary file is new, has a name that others cannot guess, and has its final mode from the start.
 */
const writeAtomicCore = async (
  path: string, text: string, within: string, mode: number | undefined, targetOf: typeof checkedTargetCore = checkedTargetCore,
): Promise<CliResult<void>> => {
  const target = await targetOf(path, within);
  if (!target.ok) return target;
  return guard('write', path, async () => {
    const temporary = `${target.value}.tmp-${process.pid}-${randomBytes(TEMPORARY_SUFFIX_BYTES).toString('hex')}`;
    try {
      const info = await stat(target.value).catch(() => null);
      const finalMode = mode ?? (info?.isFile() === true ? info.mode & 0o777 : undefined);
      await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: finalMode ?? DEFAULT_FILE_MODE });
      if (finalMode !== undefined) await chmod(temporary, finalMode);
      await rename(temporary, target.value);
    } catch (cause) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw cause;
    }
  });
};

const writeAtomic = (path: string, text: string, within: string, mode: number | undefined): Promise<CliResult<void>> =>
  writeAtomicCore(path, text, within, mode, checkedTarget);

/**
 * Remove the file at `path` after a failed write, but only when the path still holds the file that the write created
 * (`created`). A file that another process put there in the meantime stays. With no knowledge of the created file, the
 * file at the path is removed: the path was new when the write began.
 */
const removeCreated = async (path: string, created: Stats | undefined): Promise<void> => {
  const now = await lstat(path).catch(() => null);
  if (now === null) return;
  if (created !== undefined && (now.dev !== created.dev || now.ino !== created.ino)) return;
  await rm(path, { force: true }).catch(() => undefined);
};

/**
 * Create the file with the flag `wx` and write the text. The value is false when the path exists already. A write that
 * fails after the create (a full disk, an I/O error) closes the file and removes it, so the failure leaves no part of a file.
 */
const createExclusive = async (path: string, text: string, mode: number, sync?: true): Promise<boolean> => {
  let handle: FileHandle;
  try {
    handle = await open(path, 'wx', mode);
  } catch (cause) {
    if (errorCode(cause) === 'EEXIST') return false;
    throw cause;
  }
  let created: Stats | undefined;
  try {
    created = await handle.stat();
    await handle.writeFile(text, 'utf8');
    if (sync === true) await handle.sync();
    await handle.close();
    return true;
  } catch (cause) {
    await handle.close().catch(() => undefined);
    await removeCreated(path, created);
    throw cause;
  }
};

/** Some file systems reject directory sync. An open error or a failed sync for any other reason is still an error. */
const syncDirectory = async (path: string): Promise<void> => {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } catch (cause) {
    const code = errorCode(cause);
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw cause;
  } finally {
    await handle.close();
  }
};

/** The first `limit` names of the folder. The folder handle reads one entry at a time, so the rest of the folder stays unread. */
const readNames = async (path: string, limit: number): Promise<string[]> => {
  const folder = await opendir(path);
  const names: string[] = [];
  try {
    while (names.length < limit) {
      const entry = await folder.read();
      if (entry === null) break;
      names.push(entry.name);
    }
    return names;
  } finally {
    await folder.close().catch(() => undefined);
  }
};

/**
 * Create the folder, and no parent. A folder that is there already is no error. Another process can make it between the check of
 * the caller and this call. Anything else at the path, a link included, keeps the error of the system.
 */
const makeOneFolder = async (path: string, mode: number | undefined): Promise<void> => {
  try {
    await mkdir(path, mode === undefined ? undefined : { mode });
  } catch (cause) {
    if (errorCode(cause) !== 'EEXIST' || !(await lstat(path)).isDirectory()) throw cause;
  }
};

const nodeFs: Fs = {
  readText: (path) => guard('read', path, () => readFile(path, 'utf8')),
  readTextLimited: async (path, maxBytes, decode = 'lenient') => {
    const bytes = await guard('read', path, () => readBounded(path, maxBytes));
    if (!bytes.ok) return bytes;
    if (bytes.value === null) return failure(`cannot read ${path}: larger than ${maxBytes} bytes`);
    return decode === 'fatal' ? decodeStrict(path, bytes.value) : ok(bytes.value.toString('utf8'));
  },
  digestFile: (path, textLimit, maxBytes, access) => guard('read', path, async () => {
    const range = { start: 0, end: maxBytes };
    if (access !== 'no-follow') return digestBytes(createReadStream(path, range), textLimit, maxBytes);
    const handle = await open(path, CHECKED_OPEN_FLAGS);
    try {
      if (!(await handle.stat()).isFile()) return null;
      return await digestBytes(handle.createReadStream({ ...range, autoClose: false }), textLimit, maxBytes);
    } finally {
      await handle.close();
    }
  }),
  writeText: (path, text) => guard('write', path, () => writeFile(path, text, 'utf8')),
  writeTextExclusive: (path, text, mode, sync) => guard('write', path, () => createExclusive(path, text, mode, sync)),
  syncDirectory: (path) => guard('sync', path, () => syncDirectory(path)),
  writeTextAtomic: (path, text, within, mode) => writeAtomic(path, text, within, mode),
  stat: async (path) => {
    const info = await statInfo(path);
    return info.ok ? ok(info.value?.kind ?? null) : info;
  },
  statInfo,
  lstatInfo,
  openChecked,
  openCheckedCore: (path, request) => openCheckedCore(path, request),
  writeTextAtomicCore: (path, text, within, mode) => writeAtomicCore(path, text, within, mode),
  lstat: linkKind,
  chmod: (path, mode) => guard('change the mode of', path, () => chmod(path, mode)),
  realpath: resolved,
  mkdir: (path, mode) =>
    guard('create', path, async () => void (await mkdir(path, mode === undefined ? { recursive: true } : { recursive: true, mode }))),
  mkdirOne: (path, mode) => guard('create', path, () => makeOneFolder(path, mode)),
  list: (path) => guard('list', path, async () => (await readdir(path)).sort()),
  listLimited: async (path, limit) => {
    if (!Number.isInteger(limit) || limit < 0) return failure(`cannot list ${path}: the limit ${limit} is not a whole number, 0 or more`);
    return guard('list', path, () => readNames(path, limit));
  },
  rename: (from, to) => guard('rename', from, () => rename(from, to)),
  remove: (path) => guard('remove', path, () => rm(path, { recursive: true, force: true })),
  removeFile: (path) => guard('remove', path, () => rm(path, { force: true })),
  removeEmptyDir: async (path) => {
    try {
      await rmdir(path);
      return ok(undefined);
    } catch (cause) {
      return errorCode(cause) === 'ENOENT' ? ok(undefined) : failure(`cannot remove ${path}: ${errorCode(cause)}`);
    }
  },
  copyTree: (from, to, skip) => guard('copy', from, () => copyEntry(from, to, skip, 0)),
};

const GIT_REPO_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
] as const;

/** The child environment, with the C locale and no git prompt by default. The caller can select UTC. */
const runEnvOf = (options: RunOptions | undefined): NodeJS.ProcessEnv => {
  const base = options?.inheritEnv === true ? process.env : { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
  const env = options?.utc === true ? { ...base, TZ: 'UTC0' } : base;
  if (options?.stateRepo === undefined) return env;
  const stateEnv = env === process.env ? { ...env } : env;
  for (const name of GIT_REPO_ENV) delete stateEnv[name];
  if (options.stateRepo.indexFile !== undefined) stateEnv['GIT_INDEX_FILE'] = options.stateRepo.indexFile;
  return stateEnv;
};

/** Write the text to the standard input of the program, then end that input. With no text, the input stays as it is. */
const feedInput = (stdin: Writable | null, input: string | undefined): void => {
  if (input === undefined) return;
  // A program that ends before it reads the text closes the pipe: that is no error of this run.
  stdin?.once('error', () => undefined);
  stdin?.end(input, 'utf8');
};

const runPlain = (command: string, args: readonly string[], options: RunOptions | undefined): Promise<CliResult<RunOutput>> =>
  new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      {
        cwd: options?.cwd ?? process.cwd(),
        timeout: options?.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
        killSignal: TIME_LIMIT_SIGNAL,
        maxBuffer: MAX_RUN_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: runEnvOf(options),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(ok({ exitCode: 0, stdout, stderr }));
        } else if (typeof error.code === 'number') {
          resolve(ok({ exitCode: error.code, stdout, stderr }));
        } else {
          resolve(failure(`cannot run ${command}: ${String(error.code ?? error.signal ?? 'error')}`));
        }
      },
    );
    feedInput(child.stdin, options?.input);
  });

/** Stop every process of the group that `pid` leads. */
const stopGroup = (pid: number | undefined): void => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, GROUP_STOP_SIGNAL);
  } catch {
    // The group has no process left (ESRCH): the run ends the same way.
  }
};

/**
 * Run the program as the leader of a new process group (`RunOptions.processGroup`). At the time limit, or when the output
 * passes the byte cap, every process of the group is stopped and the output pipes are closed. So the run ends at the limit
 * also when a process outside the group holds a pipe. The run ends when the first process has ended and the pipes are
 * closed. If the stop does not end the first process, the run ends `GROUP_STOP_GRACE_MS` after the stop, with the failure
 * of the stop. The abort of `RunOptions.signal` stops the group in the same way. The value has the same form as the value
 * of `runPlain`.
 */
const runInGroup = (command: string, args: readonly string[], options: RunOptions): Promise<CliResult<RunOutput>> =>
  new Promise((resolve) => {
    if (options.signal?.aborted === true) {
      resolve(failure(`cannot run ${command}: ${ABORT_CODE}`));
      return;
    }
    const child = spawn(command, [...args], { cwd: options.cwd ?? process.cwd(), env: runEnvOf(options), detached: true });
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[], bytes: 0, tooLarge: false };
    const text = (chunks: Buffer[]): string => Buffer.concat(chunks).toString('utf8');
    const timers: { limit?: NodeJS.Timeout; grace?: NodeJS.Timeout } = {};
    let settled = false;

    const settle = (result: CliResult<RunOutput>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timers.limit);
      clearTimeout(timers.grace);
      options.signal?.removeEventListener('abort', stop);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('close', onClose);
      resolve(result);
    };
    const stoppedResult = (): CliResult<RunOutput> =>
      output.tooLarge
        ? failure(`cannot run ${command}: ${GROUP_OUTPUT_TOO_LARGE}`)
        : failure(`cannot run ${command}: ${GROUP_STOP_SIGNAL}`);
    const stop = (): void => {
      stopGroup(child.pid);
      child.stdout.destroy();
      child.stderr.destroy();
      // The first process may stay alive after the stop. Then the run does not wait for its end.
      timers.grace ??= setTimeout(() => {
        child.stdin.destroy();
        child.unref();
        settle(stoppedResult());
      }, GROUP_STOP_GRACE_MS);
    };
    const keep =
      (chunks: Buffer[]) =>
      (chunk: Buffer): void => {
        output.bytes += chunk.length;
        if (output.bytes <= MAX_RUN_OUTPUT_BYTES) chunks.push(chunk);
        else {
          output.tooLarge = true;
          stop();
        }
      };
    const onStdout = keep(output.stdout);
    const onStderr = keep(output.stderr);
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (output.tooLarge) settle(stoppedResult());
      else if (code === null) settle(failure(`cannot run ${command}: ${String(signal ?? 'error')}`));
      else settle(ok({ exitCode: code, stdout: text(output.stdout), stderr: text(output.stderr) }));
    };

    timers.limit = setTimeout(stop, options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
    options.signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    // This listener stays after the run ends: an error event with no listener would end the process.
    child.on('error', (error) => settle(failure(`cannot run ${command}: ${errorCode(error)}`)));
    child.on('close', onClose);
    feedInput(child.stdin, options.input);
  });

/** The signals that a held run forwards to the process group of its program. */
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const attachedEndOf = (code: number | null, signal: NodeJS.Signals | null): AttachedEnd => {
  if (code !== null) return { kind: 'code', code };
  if (signal === null) return { kind: 'spawn', code: 'error' };
  return { kind: 'signal', signal, number: osConstants.signals[signal] };
};

/**
 * Run the program with the terminal of this process (`Deps.runAttached`). A held run starts the program as the leader of a new
 * process group with no standard input. While it runs, INT, TERM and HUP go on to that group only, and the handlers are removed at
 * every end. At `maxMs` the group gets TERM, then KILL after `killGraceMs`; the run ends `GROUP_STOP_GRACE_MS` after the KILL, also
 * when the first process has not ended. When the first process ends after `maxMs`, the group gets KILL once at that moment, the
 * timers end, and the run ends at once. A run that is not held has no group, no handler and no limit.
 */
const runAttachedProgram = (command: string, args: readonly string[], options: AttachedOptions = {}): Promise<AttachedEnd> =>
  new Promise((resolve) => {
    const held = options.held === true;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        stdio: held ? ['ignore', 'inherit', 'inherit'] : 'inherit',
        cwd: options.cwd,
        detached: held,
        windowsHide: true,
        ...(options.extraEnv === undefined ? {} : { env: { ...process.env, ...options.extraEnv } }),
      });
    } catch (error) {
      // An argument that spawn refuses at once (an empty program name) throws before a child or a handler exists.
      resolve({ kind: 'spawn', code: errorCode(error) });
      return;
    }
    const timers: { limit?: NodeJS.Timeout; kill?: NodeJS.Timeout; end?: NodeJS.Timeout } = {};
    let limited = false;
    let killSent = false;
    let settled = false;

    const toGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group has no process left (ESRCH): there is nothing to signal.
      }
    };
    const forwarders = held ? FORWARDED_SIGNALS.map((signal) => ({ signal, handler: () => toGroup(signal) })) : [];

    const settle = (end: AttachedEnd): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timers.limit);
      clearTimeout(timers.kill);
      clearTimeout(timers.end);
      for (const { signal, handler } of forwarders) process.off(signal, handler);
      child.off('close', onClose);
      // After the limit the first process may still run. Then the run does not wait for it.
      child.unref();
      resolve(end);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (!limited) {
        settle(attachedEndOf(code, signal));
        return;
      }
      // The first process has ended after the limit. The group number is still ours now, so one KILL stops what is left of the group.
      // The timers end here, so no later KILL can reach a group that has taken the number.
      if (!killSent) toGroup('SIGKILL');
      settle({ kind: 'limit' });
    };
    const stopAtLimit = (): void => {
      limited = true;
      toGroup('SIGTERM');
      timers.kill = setTimeout(() => {
        killSent = true;
        toGroup('SIGKILL');
        timers.end = setTimeout(() => settle({ kind: 'limit' }), GROUP_STOP_GRACE_MS);
      }, options.killGraceMs ?? GROUP_STOP_GRACE_MS);
    };

    for (const { signal, handler } of forwarders) process.on(signal, handler);
    if (held && options.maxMs !== undefined) timers.limit = setTimeout(stopAtLimit, options.maxMs);
    child.once('error', (error) => settle({ kind: 'spawn', code: errorCode(error) }));
    child.on('close', onClose);
  });

/** The largest pid of a 32-bit pid_t. A pid of 0 or 1, or a negative pid, names a process group or every process. */
const MAX_PID = 2_147_483_647;
const FIRST_SIGNALLED_PID = 2;

/** The pid must be a whole number that names one process other than init, and not the process of this program. */
const checkedPidCore = (pid: number, ownPid: number): CliResult<number> =>
  Number.isSafeInteger(pid) && pid >= FIRST_SIGNALLED_PID && pid <= MAX_PID && pid !== ownPid
    ? ok(pid)
    : failure(`cannot signal the process ${String(pid)}: it is not the pid of one other process`);

const checkedPid = (pid: number): CliResult<number> => checkedPidCore(pid, process.pid);

/** The signal of a call: TERM ends the process, and 0 only asks whether the process exists. */
type ProcessSignal = 'SIGTERM' | 0;

/** Send the signal to the process. The value is false when no process has the pid. EPERM means that the process exists. */
const signalProcess = (pid: number, signal: ProcessSignal): CliResult<boolean> => {
  try {
    process.kill(pid, signal);
    return ok(true);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ESRCH') return ok(false);
    if (code === 'EPERM' && signal === 0) return ok(true);
    return failure(`cannot signal the process ${pid}: ${code}`);
  }
};

const terminateProcess = (pid: number): CliResult<'sent' | 'gone'> => {
  const checked = checkedPid(pid);
  if (!checked.ok) return checked;
  const sent = signalProcess(checked.value, 'SIGTERM');
  return sent.ok ? ok(sent.value ? 'sent' : 'gone') : sent;
};

/** The time limit for the read of the state of one process. */
const PROCESS_STATE_TIMEOUT_MS = 2_000;
/** The first letter of the state that `ps` prints for a process that has ended and waits for its parent to collect its exit status. */
const ZOMBIE_STATE = 'Z';

/**
 * True only when `ps` says that the process is a zombie: it has ended, and only its entry in the process table is left until its
 * parent collects the exit status. The signal 0 still reaches a zombie. Any other result (no `ps`, a failed call, a timeout, an
 * answer that is empty or not a state) is false, so a process that may run is never counted as ended.
 */
const isZombie = (pid: number): boolean => {
  const read = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: PROCESS_STATE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  return read.status === 0 && read.stdout.trim().startsWith(ZOMBIE_STATE);
};

const processRuns = (pid: number): CliResult<boolean> => {
  const checked = checkedPidCore(pid, process.pid);
  if (!checked.ok) return checked;
  const signalled = signalProcess(checked.value, 0);
  return signalled.ok && signalled.value ? ok(!isZombie(checked.value)) : signalled;
};

const MAX_RANDOM_BYTES = 64;

const randomHexText = (bytes: number): CliResult<string> =>
  Number.isInteger(bytes) && bytes >= 1 && bytes <= MAX_RANDOM_BYTES
    ? ok(randomBytes(bytes).toString('hex'))
    : failure(`cannot make random text: ${bytes} bytes is not a whole number from 1 to ${MAX_RANDOM_BYTES}`);

/**
 * The node program and the real path of the script, which is the second word of the arguments of a process. An empty list when the
 * process has no script path or the path cannot be resolved: a made-up path would start another program.
 */
export const programArgvOf = (execPath: string, script: string | undefined): readonly string[] => {
  if (script === undefined) return [];
  try {
    return [execPath, realpathSync(script)];
  } catch {
    return [];
  }
};

const STDIN_FD = 0;
const STDOUT_FD = 1;
const STDERR_FD = 2;

const promptTerminal = (): ReturnType<Deps['promptTerminal']> => {
  if (!isatty(STDIN_FD) || !isatty(STDERR_FD)) return null;
  try {
    if (fstatSync(STDIN_FD, { bigint: true }).rdev !== fstatSync(STDERR_FD, { bigint: true }).rdev) return null;
    const columns = process.stderr.columns;
    return { columns: columns > 0 ? columns : maxDisplayWidth };
  } catch {
    return null;
  }
};

/**
 * Write the text to stdout and wait for the write. A failed write gives the callback an error, and then the stream emits it too: a
 * stream with no listener for that event ends the process. So a listener stays until the event has passed (the event comes in the
 * same turn as the callback, before the next macrotask).
 */
const writeStdoutText = (text: string): Promise<CliResult<void>> =>
  new Promise((resolve) => {
    const out = process.stdout;
    const failed = (error: Error): void => resolve(failure(`cannot write to the output: ${errorCode(error)}`));
    out.once('error', failed);
    out.write(text, (error) => {
      if (error === null || error === undefined) {
        out.off('error', failed);
        resolve(ok(undefined));
        return;
      }
      failed(error);
      setImmediate(() => out.off('error', failed));
    });
  });

export const createNodeDeps = (): Deps => ({
  fs: nodeFs,
  run: (command, args, options) =>
    options?.processGroup === true && process.platform !== NATIVE_WINDOWS
      ? runInGroup(command, args, options)
      : runPlain(command, args, options),
  runAttached: runAttachedProgram,
  stdinIsTTY: stdinIsTerminal(),
  stdoutIsTTY: process.stdout.isTTY === true,
  stdoutIsTerminal: () => isatty(STDOUT_FD),
  promptTerminal,
  stdoutColumns: () => isatty(STDOUT_FD) && process.stdout.columns > 0 ? process.stdout.columns : null,
  parentPid: () => process.ppid,
  writeStdout: writeStdoutText,
  readStdin,
  prompt: (question) =>
    new Promise((resolve) => {
      const lines = createInterface({ input: process.stdin, output: process.stderr });
      let answered = false;
      lines.once('close', () => {
        if (!answered) resolve(failure('no answer was given'));
      });
      lines.question(question, (answer) => {
        answered = true;
        lines.close();
        resolve(ok(answer.slice(0, MAX_ANSWER_CHARS)));
      });
    }),
  warn: (message) => {
    process.stderr.write(renderWarnings([message]));
  },
  env: process.env,
  signals: process,
  terminate: terminateProcess,
  isRunning: processRuns,
  randomHex: randomHexText,
  fetch: async (url, timeoutMs) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
      await response.body?.cancel();
      return ok({ status: response.status });
    } catch {
      return failure('no answer');
    }
  },
  now: () => new Date(),
  sleep: async (ms, signal) => {
    try {
      await wait(ms, undefined, { signal });
    } catch (error: unknown) {
      if (!signal?.aborted) throw error;
    }
  },
  platform: { os: process.platform, nodeVersion: process.version },
  cwd: process.cwd(),
  pid: process.pid,
  programArgv: programArgvOf(process.execPath, process.argv[1]),
  uid: typeof process.getuid === 'function' ? process.getuid() : null,
  guards: allGuardsOn,
});
