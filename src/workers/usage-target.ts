import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { usageError, type CliResult } from '../cli/errors.js';
import type { Deps, RunOutput } from '../core/deps.js';
import { absoluteEnv } from '../core/private-file.js';
import { ok } from '../core/result.js';
import { env, usageNames as names, usageOptionHints } from '../names.js';
import { parseJsonText } from '../state/load.js';

export interface UsageTargetOptions {
  readonly tokenmeter?: string | undefined;
  readonly usageDataDir?: string | undefined;
}

export interface UsageCall {
  readonly program: string;
  readonly dataDir?: string | undefined;
}

const absolutePath = (value: string): boolean => isAbsolute(value) && !value.includes('\0');

export const resolveUsageTarget = ({ tokenmeter = names.program, usageDataDir }: UsageTargetOptions = {}): CliResult<UsageCall> => {
  if (tokenmeter !== names.program && !absolutePath(tokenmeter)) return usageError(names.invalidOption, usageOptionHints.program);
  if (usageDataDir !== undefined && !absolutePath(usageDataDir)) return usageError(names.invalidOption, usageOptionHints.dataDir);
  return ok({ program: tokenmeter, dataDir: usageDataDir });
};

export const usageCallOf = (program?: string, dataDir?: string): CliResult<UsageCall> =>
  resolveUsageTarget({ tokenmeter: program, usageDataDir: dataDir });

export const isUsageExecutable = async (deps: Deps, path: string): Promise<boolean> => {
  try {
    const stat = await deps.fs.statInfo(path);
    return stat.ok && stat.value?.kind === 'file' && (stat.value.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

const usageFolder = async (deps: Deps): Promise<string> => {
  const home = absoluteEnv(deps.env, env.userHome);
  if (home === undefined) return '/';
  const folder = await deps.fs.stat(home);
  return folder.ok && folder.value === 'dir' ? home : '/';
};

export const runMeter = async (
  deps: Deps, call: UsageCall, command: readonly string[], input = '', signal?: AbortSignal,
  timeoutMs: number = names.callTimeoutMs,
): Promise<CliResult<RunOutput>> => {
  const argv = call.dataDir === undefined ? command : [...command, names.dataDirFlag, call.dataDir];
  return deps.run(call.program, argv, {
    cwd: await usageFolder(deps), timeoutMs, input, processGroup: true,
    ...(signal === undefined ? {} : { signal }),
  });
};

const busyMeter = z.object({
  schema: z.literal(names.schema), ok: z.literal(false), error: z.object({ code: z.literal('lock_held') }),
});

export const meterIsBusy = (run: RunOutput, json: unknown): boolean =>
  run.exitCode === 1 && busyMeter.safeParse(json).success;

const manifestOfMeter = z.object({
  name: z.literal(names.npmPackage), version: z.string().max(80),
  bin: z.object({ [names.program]: z.literal(names.npmEntry) }),
});

const supportsSourceSync = (version: string): boolean => {
  const match = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(version);
  if (match?.[0] !== version) return false;
  return Number(match[1]) > 0 || Number(match[2]) >= names.syncMinMinor;
};

const findOnPath = async (deps: Deps): Promise<string | null> => {
  const path = deps.env.PATH;
  if (path === undefined || path.length > names.maxSearchPathChars || path.includes('\0')) return null;
  const entries = path.split(delimiter);
  if (entries.length > names.maxSearchPathEntries) return null;
  const cwd = await usageFolder(deps);
  for (const entry of entries) {
    const candidate = resolve(cwd, entry, names.program);
    const stat = await deps.fs.statInfo(candidate);
    if (!stat.ok) return null;
    if (stat.value?.kind === 'file' && (stat.value.mode & 0o111) !== 0) return candidate;
  }
  return null;
};

/** The npm CLI does not have a version flag. Read the manifest of the exact bin entry. */
export const supportedUsageTarget = async (deps: Deps, call: UsageCall): Promise<UsageCall | null> => {
  const candidate = call.program === names.program ? await findOnPath(deps) : call.program;
  if (candidate === null || !(await isUsageExecutable(deps, candidate))) return null;
  const real = await deps.fs.realpath(candidate);
  if (!real.ok) return null;
  const packageDir = dirname(dirname(real.value));
  if (real.value !== join(packageDir, names.npmEntry)) return null;
  const file = await deps.fs.openChecked(join(packageDir, names.npmManifest), {
    uid: null, maxBytes: names.maxManifestBytes, access: 'content',
  });
  if (!file.ok || file.value.state !== 'opened' || file.value.text === null) return null;
  const json = parseJsonText(file.value.text);
  if (!json.ok) return null;
  const manifest = manifestOfMeter.safeParse(json.value);
  return manifest.success && supportsSourceSync(manifest.data.version) ? { ...call, program: real.value } : null;
};
