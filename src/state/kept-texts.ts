import { join, relative } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { MAX_LOST_ITEMS, namedItems } from '../core/root-paths.js';
import { claudeSettings, commandText, dirs, keptTexts, localFileModes, program, roles } from '../names.js';
import { layoutOf } from './layout.js';

/** Old text of the owner that a run replaces: a new entry in the backups folder, apart from the full backup of the run. */

const stampOf = (time: Date): string => time.toISOString().replace(/[:.]/g, '-');
export const timestampOf = (deps: Deps): string => stampOf(deps.now());

export const STAMP_PATTERN = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';

/** The end of the name of an old Claude settings file: of the coordinator, or of the worker with the id. */
export const settingsSuffix = (workerId: string | null): string => {
  const session = workerId === null ? roles.coordinator : `${roles.worker}-${workerId}`;
  return `${keptTexts.settings}-${session}${claudeSettings.suffix}`;
};

const STAMP_PREFIX = new RegExp(`^${STAMP_PATTERN}-`);

/** True only for a backup file name of the named worker. */
export const isWorkerSettingsBackup = (name: string, id: string): boolean => {
  const prefix = STAMP_PREFIX.exec(name)?.[0];
  return prefix !== undefined && name.slice(prefix.length) === settingsSuffix(id);
};

const REPAIR_COPY = new RegExp(`^${STAMP_PATTERN}-${keptTexts.repair}-([0-9a-f]{16})-[1-9][0-9]{0,2}-[a-z0-9_.-]+$`);
const WORKER_SETTINGS = new RegExp(`^${STAMP_PATTERN}-${keptTexts.settings}-${roles.worker}-[a-z0-9-]+\\${claudeSettings.suffix}$`);

/** The names that factory gives, one pattern for each kind. An entry with another name is not ours. */
const KEPT_NAMES = [
  new RegExp(`^${STAMP_PATTERN}-block-[a-z][a-z0-9-]{0,31}\\.md$`),
  REPAIR_COPY,
  // The files of the workers never push out a file of the coordinator.
  new RegExp(`^${STAMP_PATTERN}-${keptTexts.settings}-${roles.coordinator}\\${claudeSettings.suffix}$`),
  WORKER_SETTINGS,
];

const takenPath = (home: string, path: string, command: string): CliResult<never> =>
  failure(
    `${relative(home, path)} exists already, so ${program} does not write the backup there`,
    `Move it away, then run "${commandText(command)}" again.`,
  );

/**
 * Write one new file `<stamp>-<suffix>` with mode 600 and return its path. With `nextName`, try up to ten adjacent stamps.
 * The create-only write never replaces a file.
 */
export const keepText = async (
  deps: Deps, home: string, suffix: string, text: string, command: string, sync?: true, nextName?: true,
): Promise<CliResult<string>> => {
  const { backupsDir } = layoutOf(home);
  const time = deps.now().getTime();
  const folder = await deps.fs.mkdir(backupsDir);
  if (!folder.ok) return folder;
  const create = async (offset: number): Promise<CliResult<string>> => {
    const path = join(backupsDir, `${stampOf(new Date(time + offset))}-${suffix}`);
    const created = await deps.fs.writeTextExclusive(path, text, localFileModes.private, sync);
    if (!created.ok) return created;
    if (created.value) return ok(path);
    return nextName === true && offset < 9 ? create(offset + 1) : takenPath(home, path, command);
  };
  return create(0);
};

/** What a prune did: the names that it deleted, and the messages of its failures. */
export interface Pruned {
  readonly removed: readonly string[];
  readonly problems: readonly string[];
}

/** The line that names the backups that a prune deleted, or null for none. */
export const deletedBackupsText = (home: string, removed: readonly string[]): string | null => {
  if (removed.length === 0) return null;
  const folder = relative(home, layoutOf(home).backupsDir);
  return `Deleted ${removed.length} old backup${removed.length === 1 ? '' : 's'} from ${folder}: ${namedItems(removed, MAX_LOST_ITEMS)}.`;
};

const oldRepairCopies = (names: readonly string[], isCurrent: (name: string) => boolean): readonly string[] => {
  const runOf = (name: string): string => REPAIR_COPY.exec(name)?.[1] ?? name;
  const runs = [...new Set(names.map(runOf))];
  const keep = new Set([...runs.slice(-keptTexts.maxEntries), ...names.filter(isCurrent).map(runOf)]);
  return names.filter((name) => !keep.has(runOf(name)));
};

/**
 * Keep the newest entries of each kind, up to `keptTexts.maxEntries`. Count repair runs as entries, not their copies.
 * The present entries or runs in `current` always stay. Paths in `current` are relative to the home.
 * Keep worker backups that a record names. If any record cannot be read, keep all worker backups.
 */
export const pruneKeptTexts = async (
  deps: Deps, home: string, current: readonly string[], readWorkerBackups: () => Promise<CliResult<ReadonlySet<string>>>,
): Promise<Pruned> => {
  const { backupsDir } = layoutOf(home);
  const names = await deps.fs.list(backupsDir);
  if (!names.ok) return { removed: [], problems: [names.error.message] };
  const removedNames: string[] = [];
  const problems: string[] = [];
  for (const pattern of KEPT_NAMES) {
    // The timestamp comes first in the name, so the sorted names run from the oldest to the newest.
    const ours: string[] = [];
    for (const name of names.value.filter((entry) => pattern.test(entry)).sort()) {
      const found = await deps.fs.lstat(join(backupsDir, name));
      if (!found.ok) problems.push(found.error.message);
      else if (found.value === 'file') ours.push(name);
    }
    const isCurrent = (name: string) => current.includes(relative(home, join(backupsDir, name)));
    const old = pattern === REPAIR_COPY ? oldRepairCopies(ours, isCurrent)
      : ours.filter((name) => !isCurrent(name)).slice(0, Math.max(0, ours.length - keptTexts.maxEntries));
    const protectedNames = pattern === WORKER_SETTINGS && old.length > 0 ? await readWorkerBackups() : ok(null);
    if (!protectedNames.ok) {
      problems.push(`Kept all ${roles.worker} settings ${dirs.backups}: ${protectedNames.error.message}`);
      continue;
    }
    for (const name of old) {
      if (protectedNames.value?.has(name) === true) continue;
      const removed = await deps.fs.remove(join(backupsDir, name));
      if (removed.ok) removedNames.push(name);
      else problems.push(removed.error.message);
    }
  }
  return { removed: removedNames, problems };
};
