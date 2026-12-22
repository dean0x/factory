import type { z } from 'zod';
import { failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ok, type Err, type Result } from '../core/result.js';
import { describeIssues } from '../core/zod.js';
import { commands, commandText, maxFileBytes, program } from '../names.js';

/**
 * What a versioned file holds, after the version check and the schema check. A state that is not valid can name the
 * file that holds the problem, when the value comes from more than one file. A file that cannot be used safely
 * (`unsafe`) is not read at all.
 */
export type DocState<T> =
  | { readonly kind: 'missing'; readonly file?: string }
  | { readonly kind: 'unparsable'; readonly message: string; readonly file?: string }
  | { readonly kind: 'valid'; readonly raw: unknown; readonly version: number; readonly value: T }
  | {
      readonly kind: 'older' | 'newer';
      readonly raw: unknown;
      readonly version: number;
      readonly message: string;
      readonly file?: string;
    }
  | { readonly kind: 'invalid'; readonly raw: unknown; readonly message: string; readonly file?: string }
  | { readonly kind: 'unsafe'; readonly message: string; readonly hint: string; readonly file?: string };

/** What a versioned file needs from its schema: the value, or an error with the key paths. A Zod schema fits. */
export interface SchemaParser<T> {
  safeParse(raw: unknown): { readonly success: true; readonly data: T } | { readonly success: false; readonly error: z.ZodError };
}

export interface VersionSpec<T> {
  readonly file: string;
  /** The key that holds the schema version, for example `schema`. */
  readonly key: string;
  /** The schema version that this factory reads and writes. */
  readonly supported: number;
  readonly schema: SchemaParser<T>;
}

/** True for a mapping of keys: not null, not a list. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const inspectParsed = <T>(raw: unknown, spec: VersionSpec<T>): DocState<T> => {
  if (!isRecord(raw)) {
    return { kind: 'invalid', raw, message: `${spec.file} must hold a mapping of keys` };
  }
  const version = raw[spec.key];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { kind: 'invalid', raw, message: `${spec.key}: must be a whole number, 1 or more` };
  }
  if (version > spec.supported) {
    return {
      kind: 'newer',
      raw,
      version,
      message: `${spec.file} has ${spec.key} ${version}, but this ${program} reads up to ${spec.supported}. Upgrade ${program}.`,
    };
  }
  if (version < spec.supported) {
    return {
      kind: 'older',
      raw,
      version,
      message: `${spec.file} has ${spec.key} ${version}, but this ${program} needs ${spec.supported}. Run "${commandText(commands.upgrade)}".`,
    };
  }
  const parsed = spec.schema.safeParse(raw);
  return parsed.success
    ? { kind: 'valid', raw, version, value: parsed.data }
    : { kind: 'invalid', raw, message: describeIssues(parsed.error) };
};

/** Turns the text of a file into a value. The error must not repeat the text: it names a position or a code. */
export type TextParser = (text: string) => Result<unknown, string>;

/** The state of a file and the text that the state comes from. The text is null when no text was read or parsed. */
export interface FileRead<T> {
  readonly state: DocState<T>;
  readonly text: string | null;
}

/** Read a file, parse its text, and check its version and its schema. A file over `maxFileBytes` is not read in full. */
export const readFileState = async <T>(
  deps: Deps,
  path: string,
  parse: TextParser,
  spec: VersionSpec<T>,
): Promise<FileRead<T>> => {
  const kind = await deps.fs.stat(path);
  if (!kind.ok) return { state: { kind: 'unparsable', message: kind.error.message }, text: null };
  if (kind.value !== 'file') return { state: { kind: 'missing' }, text: null };

  const text = await deps.fs.readTextLimited(path, maxFileBytes, 'fatal');
  if (!text.ok) return { state: { kind: 'unparsable', message: text.error.message }, text: null };
  const raw = parse(text.value);
  if (!raw.ok) return { state: { kind: 'unparsable', message: raw.error }, text: null };

  return { state: inspectParsed(raw.value, spec), text: text.value };
};

/** The state of a file, as `readFileState` gives it, with no text. */
export const inspectFile = async <T>(
  deps: Deps,
  path: string,
  parse: TextParser,
  spec: VersionSpec<T>,
): Promise<DocState<T>> => (await readFileState(deps, path, parse, spec)).state;

/** A file that cannot be used as it is. The error says why. */
export const refuse = (state: Exclude<DocState<unknown>, { kind: 'valid' }>, file: string): Err<CliError> => {
  switch (state.kind) {
    case 'missing':
      return failure(`${state.file ?? file} not found`);
    case 'unparsable':
      return failure(`${state.file ?? file} does not parse: ${state.message}`);
    case 'invalid':
      return failure(`${state.file ?? file} is invalid: ${state.message}`);
    case 'older':
    case 'newer':
      return failure(state.message);
    case 'unsafe':
      return safetyRefusal(state.message, state.hint);
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

export const requireValid = <T>(state: DocState<T>, file: string): CliResult<T> =>
  state.kind === 'valid' ? ok(state.value) : refuse(state, file);
