import { join } from 'node:path';
import { checkNoteText } from '../board/edit.js';
import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { hasFactoryHome, sessionIdentityOf } from '../hooks/hook.js';
import { boardTextLimits, capitalize, commands, commandText, coordinatorNotesFile, env, places, program, schemaIds } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';

const MAX_LINES = 10;
// Allow four UTF-8 bytes per character, the date and separators, and one line at the cut.
const TAIL_BYTES = (MAX_LINES + 1) * (4 * boardTextLimits.maxNoteChars + 32);
const USE_SESSION = `Run "${commandText(commands.note)}" from a session that ${capitalize(program)} started.`;
const TEXT_REMEDY = `Give one line of at most ${boardTextLimits.maxNoteChars} visible characters. Then run "${commandText(commands.note)}" again.`;
const CHECK_PATH = `Check the notes file and its folders, then run "${commandText(commands.doctor)}".`;

const checkNotesPath = async (deps: Deps, home: string, path: string): Promise<CliResult<void>> => {
  const plain = await requireNoLinks(deps, home, [path], CHECK_PATH);
  if (!plain.ok) return plain;
  const kind = await deps.fs.lstat(path);
  if (!kind.ok) return kind;
  return kind.value === null || kind.value === 'file'
    ? ok(undefined)
    : safetyRefusal(`${path} is not a regular file`, CHECK_PATH);
};

const noteOutput = (notes: readonly string[], saved: boolean): CommandOutput => {
  const fallback = saved ? 'Note saved.' : 'No notes.';
  return {
    lines: (notes.length === 0 ? [fallback] : notes).map((text) => ({ level: 'text', text: displayLine(text) })),
    json: { schema: schemaIds.note, saved, notes },
    warnings: [],
    failed: false,
  };
};

const readNotes = async (deps: Deps, path: string): Promise<CliResult<CommandOutput>> => {
  const read = await deps.fs.readTail(path, TAIL_BYTES);
  if (!read.ok) return read;
  if (read.value === null) return ok(noteOutput([], false));
  const { text, cut } = read.value;
  const lines = text.split('\n');
  if (cut) lines.shift();
  if (lines.at(-1) === '') lines.pop();
  return ok(noteOutput(lines.slice(-MAX_LINES), false));
};

export const runNote = async (deps: Deps, words: readonly string[], registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  if (words.length > 1) return usageError('Expected no argument or one text argument', TEXT_REMEDY);
  if (!hasFactoryHome(deps)) return usageError(`${env.home} does not name a ${places.folder}`, USE_SESSION);
  const identity = await sessionIdentityOf(deps, registry);
  if (!identity.ok) {
    return identity.error.kind === 'safety' ? identity : usageError(identity.error.message, USE_SESSION);
  }
  const { home, marker, worker } = identity.value;
  const resume = layoutOf(home).resumeDir;
  const path = worker === null ? join(resume, coordinatorNotesFile(marker)) : workerPathsOf(home, worker).notesFile;
  const plain = await checkNotesPath(deps, home, path);
  if (!plain.ok) return plain;

  const [text] = words;
  if (text === undefined) return readNotes(deps, path);
  const line = checkNoteText(commands.note, text);
  if (!line.ok) return usageError(line.error.message, TEXT_REMEDY);
  if (worker === null) {
    const created = await deps.fs.mkdirOne(resume, 0o700);
    if (!created.ok) return created;
    const checked = await checkNotesPath(deps, home, path);
    if (!checked.ok) return checked;
  }
  const saved = await deps.fs.appendLine(path, `${deps.now().toISOString()} ${line.value}`);
  return saved.ok ? ok(noteOutput([], true)) : saved;
};
