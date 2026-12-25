import { join, relative } from 'node:path';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { claudeSettings, commandText, hookSessions, keptTexts, localFileModes, program, roles, type CommandText } from '../names.js';
import { layoutOf } from './layout.js';

/** Old text of the owner that a run replaces: a new entry in the backups folder, apart from the full backup of the run. */

export const timestampOf = (deps: Deps): string => deps.now().toISOString().replace(/[:.]/g, '-');

export const STAMP_PATTERN = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';

/** The end of the name of an old Claude settings file: of the coordinator, or of the worker with the id. */
export const settingsSuffix = (workerId: string | null): string => {
  const session = workerId === null ? hookSessions.coordinator : `${roles.worker}-${workerId}`;
  return `${keptTexts.settings}-${session}${claudeSettings.suffix}`;
};

/** The names that factory gives, each with the kind of its entry. An entry with another name or of another kind is not ours. */
const KEPT_KINDS = [
  { name: new RegExp(`^${STAMP_PATTERN}-block-[a-z][a-z0-9-]{0,31}\\.md$`), kind: 'file' },
  { name: new RegExp(`^${STAMP_PATTERN}-${keptTexts.guard}$`), kind: 'dir' },
  { name: new RegExp(`^${STAMP_PATTERN}-${keptTexts.repair}-[0-9a-f]{16}-[1-9][0-9]{0,2}-[a-z0-9_.-]+$`), kind: 'file' },
  { name: new RegExp(`^${STAMP_PATTERN}-${keptTexts.settings}-(?:${hookSessions.coordinator}|${roles.worker}-[a-z0-9-]+)\\${claudeSettings.suffix}$`), kind: 'file' },
] as const;

const takenPath = (home: string, path: string, command: CommandText): CliResult<never> =>
  safetyRefusal(
    `${relative(home, path)} exists already, or is a link, so ${program} does not write the backup there`,
    `Move it away, then run "${commandText(command)}" again.`,
  );

/**
 * Write one new file `<stamp>-<suffix>` with mode 600 and return its path. The create-only write never replaces a file and never
 * follows a link, so a file or a link at the path is a stop (exit 4).
 */
export const keepText = async (deps: Deps, home: string, suffix: string, text: string, command: CommandText): Promise<CliResult<string>> => {
  const { backupsDir } = layoutOf(home);
  const path = join(backupsDir, `${timestampOf(deps)}-${suffix}`);
  const folder = await deps.fs.mkdir(backupsDir);
  if (!folder.ok) return folder;
  const created = await deps.fs.writeTextExclusive(path, text, localFileModes.private);
  if (!created.ok) return created;
  return created.value ? ok(path) : takenPath(home, path, command);
};

/** A free place in the backups folder. `madeDir` is the backups folder when the call made it, or null. */
export interface BackupPlace {
  readonly path: string;
  readonly madeDir: string | null;
}

/** The place for an old delete guard folder. An entry at the path is a stop (exit 4). */
export const guardBackupPlace = async (deps: Deps, home: string, command: CommandText): Promise<CliResult<BackupPlace>> => {
  const { backupsDir } = layoutOf(home);
  const path = join(backupsDir, `${timestampOf(deps)}-${keptTexts.guard}`);
  const before = await deps.fs.lstat(backupsDir);
  if (!before.ok) return before;
  const folder = await deps.fs.mkdir(backupsDir);
  if (!folder.ok) return folder;
  const kind = await deps.fs.lstat(path);
  if (!kind.ok) return kind;
  return kind.value === null ? ok({ path, madeDir: before.value === null ? backupsDir : null }) : takenPath(home, path, command);
};

/**
 * Remove the oldest entries of each kind, so that at most `keptTexts.maxEntries` stay. The entries of `current`, the paths that this run
 * made relative to the home, always stay. Returns the messages of the failures.
 */
export const pruneKeptTexts = async (deps: Deps, home: string, current: readonly string[]): Promise<readonly string[]> => {
  const { backupsDir } = layoutOf(home);
  const names = await deps.fs.list(backupsDir);
  if (!names.ok) return [names.error.message];
  const problems: string[] = [];
  for (const { name: pattern, kind } of KEPT_KINDS) {
    // The timestamp comes first in the name, so the sorted names run from the oldest to the newest.
    const ours: string[] = [];
    for (const name of names.value.filter((entry) => pattern.test(entry)).sort()) {
      const found = await deps.fs.lstat(join(backupsDir, name));
      if (!found.ok) problems.push(found.error.message);
      else if (found.value === kind) ours.push(name);
    }
    const older = ours.filter((name) => !current.includes(relative(home, join(backupsDir, name))));
    for (const name of older.slice(0, Math.max(0, ours.length - keptTexts.maxEntries))) {
      const removed = await deps.fs.remove(join(backupsDir, name));
      if (!removed.ok) problems.push(removed.error.message);
    }
  }
  return problems;
};
