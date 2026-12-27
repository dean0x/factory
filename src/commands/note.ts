import { join } from 'node:path';
import { checkNoteText } from '../board/edit.js';
import { usageError, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { hasFactoryHome, sessionIdentityOf } from '../hooks/hook.js';
import { capitalize, commands, commandText, coordinatorNotesFile, env, places, program, roles, schemaIds } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { readWorkerRecord } from '../workers/registry.js';

const MAX_LINES = 10;
/** The sizes of the reads of the end of the file. The second read holds the last lines also when each one is as long as a command line can be. */
const TAIL_BYTES = [65_536, 16_777_216] as const;
const USE_SESSION = `Run "${commandText(commands.note)}" from a session that ${capitalize(program)} started.`;
const TEXT_REMEDY = `Give one line of text. Then run "${commandText(commands.note)}" again.`;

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
  let lines: readonly string[] = [];
  for (const bytes of TAIL_BYTES) {
    const read = await deps.fs.readTail(path, bytes);
    if (!read.ok) return read;
    if (read.value === null) return ok(noteOutput([], false));
    const { text, cut } = read.value;
    const all = text.split('\n');
    // The first line of a cut text is only the end of a line. The last line break ends the file.
    lines = all.slice(cut ? 1 : 0, all.at(-1) === '' ? -1 : undefined);
    if (!cut || lines.length >= MAX_LINES) break;
  }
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
  if (worker !== null) {
    const record = await readWorkerRecord(deps, home, worker);
    if (!record.ok) return record;
    if (record.value.state !== 'valid') return usageError(`${env.session} is not the id of a ${roles.worker} of ${home}`, USE_SESSION);
  }
  const resume = layoutOf(home).resumeDir;
  const path = worker === null ? join(resume, coordinatorNotesFile(marker)) : workerPathsOf(home, worker).notesFile;

  const [text] = words;
  if (text === undefined) return readNotes(deps, path);
  const line = checkNoteText(commands.note, text);
  if (!line.ok) return usageError(line.error.message, TEXT_REMEDY);
  if (worker === null) {
    const created = await deps.fs.mkdirOne(resume, 0o700);
    if (!created.ok) return created;
  }
  const saved = await deps.fs.appendLine(path, `${deps.now().toISOString()} ${line.value}`);
  return saved.ok ? ok(noteOutput([], true)) : saved;
};
