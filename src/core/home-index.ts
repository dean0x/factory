import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { usageError, type CliResult } from '../cli/errors.js';
import { absolutePath, slug } from '../config/primitives.js';
import { commandText, env, files, flagText, flags, homeIndex, places, program, type CommandText } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { Deps } from './deps.js';
import { parseCloneUrl, repoKeyOf } from './clone-url.js';
import { currentCommonDir, GIT_ENTRY, readOwnOrigin } from './git.js';
import { comparable, folderKeyOf, isSameOrInside, realPathOf } from './paths.js';
import { changePrivateFile, readPrivateText, userStatePathOf } from './private-file.js';
import { err, ok, type Result } from './result.js';
import { describeIssues } from './zod.js';

const entrySchema = z.strictObject({
  [homeIndex.keys.home]: absolutePath,
  [homeIndex.keys.id]: slug,
  [homeIndex.keys.projects]: z.array(absolutePath).max(homeIndex.maxProjects),
  // Any value parses, and no command decides by it. A write keeps the value that is there (`textWithEntry`).
  [homeIndex.keys.origin]: z.unknown().optional(),
});

const indexSchema = z.strictObject({
  [homeIndex.keys.schema]: z.literal(homeIndex.schema),
  [homeIndex.keys.homes]: z.array(entrySchema).max(homeIndex.maxHomes),
});

/** One node home in the index: its folder, its id, the real path of each of its projects and, in some entries, an origin. */
export type HomeEntry = z.infer<typeof entrySchema>;

/** The index file, in the state folder of the user (see `userStatePathOf`). It is null when no variable names a folder. */
export const indexPathOf = (deps: Deps): string | null => userStatePathOf(deps, files.homeIndex);

/** The entries of an index text. A file that does not exist holds no entry. The error is the reason. */
const entriesOf = (text: string | null): Result<readonly HomeEntry[], string> => {
  if (text === null) return ok([]);
  const json = parseJsonText(text);
  if (!json.ok) return json;
  const parsed = indexSchema.safeParse(json.value);
  return parsed.success ? ok(parsed.data[homeIndex.keys.homes]) : err(describeIssues(parsed.error));
};

/**
 * The entries of the index file. A file that does not exist holds no entry. The error is the reason.
 */
export const readHomeIndex = async (deps: Deps, path: string): Promise<Result<readonly HomeEntry[], string>> => {
  const text = await readPrivateText(deps, path, homeIndex.maxBytes);
  return text.ok ? entriesOf(text.value) : text;
};

/** The entries with `entry` in place of the entry of the same home, or at the end. */
const withEntry = (entries: readonly HomeEntry[], entry: HomeEntry): readonly HomeEntry[] => {
  const key = homeIndex.keys.home;
  return entries.some((candidate) => candidate[key] === entry[key])
    ? entries.map((candidate) => (candidate[key] === entry[key] ? entry : candidate))
    : [...entries, entry];
};

/**
 * The text of the index with the entry added. An entry that has no origin takes the origin of the old entry of the same home, with
 * its value. When the index has no room for the entry, the entries whose home is gone are dropped first. A home that cannot be
 * checked stays.
 */
const textWithEntry = async (
  deps: Deps,
  path: string,
  current: string | null,
  wanted: HomeEntry,
): Promise<Result<string, string>> => {
  const entries = entriesOf(current);
  if (!entries.ok) return err(`${path} cannot be read: ${entries.error}`);
  const existing = entries.value.find((candidate) => candidate[homeIndex.keys.home] === wanted[homeIndex.keys.home]);
  const { origin } = homeIndex.keys;
  const entry = existing !== undefined && origin in existing && !(origin in wanted) ? { ...wanted, [origin]: existing[origin] } : wanted;
  const added = withEntry(entries.value, entry);
  const next = added.length > homeIndex.maxHomes ? withEntry(await withoutGoneHomes(deps, entries.value), entry) : added;
  if (next.length > homeIndex.maxHomes) return err(`the ${places.list} lists the most ${places.folder}s that it can: ${homeIndex.maxHomes}`);
  return ok(`${JSON.stringify({ [homeIndex.keys.schema]: homeIndex.schema, [homeIndex.keys.homes]: next }, null, 2)}\n`);
};

/**
 * The result of a write of the index. The warning names a lock file that stays after a saved change, or it is null. A change
 * that is saved with a lock file left counts as written.
 */
export interface HomeWrite {
  readonly warning: string | null;
}

/**
 * Put the home in the index file. An entry of the same home is replaced. A file that cannot be read stays as it is.
 * The file is written atomically, with mode 0600, under a lock (see `changePrivateFile`). The error is the reason. A change
 * that is saved with only the lock file left (`writeState` is `saved-lock-left`) is a success, and the warning names the
 * lock file.
 */
export const recordHome = async (
  deps: Deps,
  path: string,
  entry: HomeEntry,
): Promise<Result<HomeWrite, string>> => {
  if (entry[homeIndex.keys.projects].length > homeIndex.maxProjects) {
    return err(`a ${places.folder} can list at most ${homeIndex.maxProjects} projects`);
  }
  const written = await changePrivateFile(deps, path, homeIndex.maxBytes, (current) => textWithEntry(deps, path, current, entry));
  if (written.ok) return ok({ warning: null });
  return written.error.writeState === 'saved-lock-left' ? ok({ warning: written.error.message }) : err(written.error.message);
};

/** A node home for the index: its folder, its id and the paths of its projects as its config holds them. */
export interface IndexedNode {
  readonly home: string;
  readonly id: string;
  readonly projects: readonly string[];
  /**
   * True when this run made the root. Its entry then gets the origin `own`, because version 0.7.0 reads an entry without it as a
   * folder that came from another machine.
   */
  readonly newRoot?: boolean;
}

/**
 * Put a node home in the index, so that a command finds it from a project folder. The error is a sentence that says the
 * index was not updated and why. `indexPath` is null when no variable names a folder. A saved entry with a lock file left is
 * a success, and the warning names the index and the lock file. The caller decides what an error means: `init` undoes its
 * work, and `upgrade` warns.
 */
export const recordNode = async (deps: Deps, indexPath: string | null, node: IndexedNode): Promise<Result<HomeWrite, string>> => {
  if (indexPath === null) {
    return err(`The ${places.list} was not updated: ${env.stateHome} and ${env.userHome} name no folder.`);
  }
  const realHome = await realPathOf(deps, node.home);
  if (!realHome.ok) return err(`The ${places.list} ${indexPath} was not updated: ${realHome.error.message}`);
  const recorded = await recordHome(
    deps,
    indexPath,
    {
      [homeIndex.keys.home]: realHome.value,
      [homeIndex.keys.id]: node.id,
      [homeIndex.keys.projects]: node.projects.map((project) => resolve(realHome.value, project)),
      ...(node.newRoot === true ? { [homeIndex.keys.origin]: homeIndex.ownOrigin } : {}),
    },
  );
  if (!recorded.ok) return err(`The ${places.list} ${indexPath} was not updated: ${recorded.error}`);
  return ok({ warning: recorded.value.warning === null ? null : `The ${places.list} ${indexPath}: ${recorded.value.warning}` });
};

/** The entry of the index that has this home, as it is written or by its real path, or null when no entry has it. */
export const entryOfHome = async (deps: Deps, entries: readonly HomeEntry[], home: string): Promise<HomeEntry | null> => {
  const real = await realPathOf(deps, home);
  const wanted = [home, ...(real.ok ? [real.value] : [])].map((candidate) => comparable(deps, candidate));
  return entries.find((entry) => wanted.includes(comparable(deps, entry[homeIndex.keys.home]))) ?? null;
};

/** Whether the folder of the home holds its config file. 'unknown' is a home that cannot be checked. */
type HomeState = 'present' | 'gone' | 'unknown';

const homeStateOf = async (deps: Deps, home: string): Promise<HomeState> => {
  const kind = await deps.fs.stat(join(home, files.config));
  if (!kind.ok) return 'unknown';
  return kind.value === 'file' ? 'present' : 'gone';
};

/** True when the folder of the home still holds its config file. */
const homeExists = async (deps: Deps, home: string): Promise<boolean> => (await homeStateOf(deps, home)) === 'present';

/** The entries whose home is not known to be gone. Each home is checked once. */
const withoutGoneHomes = async (deps: Deps, entries: readonly HomeEntry[]): Promise<readonly HomeEntry[]> => {
  const kept: HomeEntry[] = [];
  for (const candidate of entries) {
    if ((await homeStateOf(deps, candidate[homeIndex.keys.home])) !== 'gone') kept.push(candidate);
  }
  return kept;
};

/** The homes of the entries that no longer hold a config file. Each home is checked once. */
export const goneHomes = async (deps: Deps, entries: readonly HomeEntry[]): Promise<readonly string[]> => {
  const gone: string[] = [];
  for (const entry of entries) {
    const home = entry[homeIndex.keys.home];
    if (!gone.includes(home) && !(await homeExists(deps, home))) gone.push(home);
  }
  return gone;
};

/**
 * The folder of the deepest root in the list that is `folder` or holds it, or null. Both sides are compared by real path, and
 * on macOS with no case. A root that no longer holds its config file is ignored. A `factory.yaml` that the list does not list,
 * for example one in a project clone, is not a root here.
 */
export const deepestListedRootOf = async (
  deps: Deps,
  entries: readonly HomeEntry[],
  folder: string,
): Promise<CliResult<string | null>> => {
  const real = await realPathOf(deps, folder);
  if (!real.ok) return real;
  const wanted = comparable(deps, real.value);
  let deepest: { readonly root: string; readonly key: string } | null = null;
  for (const entry of entries) {
    const root = entry[homeIndex.keys.home];
    const key = await folderKeyOf(deps, root);
    if (!isSameOrInside(key, wanted) || (deepest !== null && deepest.key.length >= key.length)) continue;
    if (await homeExists(deps, root)) deepest = { root, key };
  }
  return ok(deepest?.root ?? null);
};

export interface IndexedProject {
  readonly home: string;
  /** The real path of the project. */
  readonly project: string;
}

export type IndexMatch =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly home: string }
  | { readonly kind: 'tie'; readonly homes: readonly string[] };

/**
 * The home of the deepest project path that holds the folder. Two different homes that list that same project are
 * a tie. All paths are real paths.
 */
export const matchFolder = (projects: readonly IndexedProject[], folder: string): IndexMatch => {
  const holding = projects.filter(({ project }) => isSameOrInside(project, folder));
  const deepest = Math.max(0, ...holding.map(({ project }) => project.length));
  return matchOfHomes(holding.filter(({ project }) => project.length === deepest).map(({ home }) => home));
};

/** No home, one home, or a tie between the different homes of the list. */
const matchOfHomes = (homes: readonly string[]): IndexMatch => {
  const sorted = [...new Set(homes)].sort();
  const [first, ...others] = sorted;
  if (first === undefined) return { kind: 'none' };
  return others.length === 0 ? { kind: 'one', home: first } : { kind: 'tie', homes: sorted };
};

const unusable = (path: string, reason: string, command: CommandText): CliResult<never> =>
  usageError(
    `the ${places.list} ${path} cannot be used: ${reason}`,
    `Fix or remove that file, or use ${flagText(flags.home)} DIR. Then run "${commandText(command)}" again.`,
  );

/** The entries of the index file, or null when no variable names a folder for it. An index that cannot be read is an error. */
const readEntries = async (deps: Deps, command: CommandText): Promise<CliResult<readonly HomeEntry[] | null>> => {
  const path = indexPathOf(deps);
  if (path === null) return ok(null);
  const entries = await readHomeIndex(deps, path);
  return entries.ok ? ok(entries.value) : unusable(path, entries.error, command);
};

/** Every project of every entry, with the home of its entry. */
const projectsOf = (entries: readonly HomeEntry[]): readonly IndexedProject[] =>
  entries.flatMap((entry) => entry[homeIndex.keys.projects].map((project) => ({ home: entry[homeIndex.keys.home], project })));

/**
 * The candidates whose home is not known to be gone. A home that cannot be checked counts, so no other home is chosen in its
 * place. Each home is checked once.
 */
const notGoneOf = async (deps: Deps, candidates: readonly IndexedProject[]): Promise<readonly IndexedProject[]> => {
  const kept: IndexedProject[] = [];
  const checked = new Map<string, HomeState>();
  for (const candidate of candidates) {
    const state = checked.get(candidate.home) ?? (await homeStateOf(deps, candidate.home));
    checked.set(candidate.home, state);
    if (state !== 'gone') kept.push(candidate);
  }
  return kept;
};

/** How to name the home. Some commands have no home flag, so the folder comes first. */
const chooseHomeHint = (command: CommandText): string =>
  `Run "${commandText(command)}" again in the ${places.folder} that you want, or with ${flagText(flags.home)} DIR.`;

/** The home that a match names: its one home, or null for none. Two homes are an error, and `tie` is the start of its message. */
const homeOfMatch = (match: IndexMatch, tie: string, command: CommandText): CliResult<string | null> => {
  switch (match.kind) {
    case 'none':
      return ok(null);
    case 'one':
      return ok(match.home);
    case 'tie':
      return usageError(
        `${tie}: ${match.homes.join(', ')}`,
        chooseHomeHint(command),
      );
    default: {
      const unreachable: never = match;
      return unreachable;
    }
  }
};

/** The home whose project holds the current folder, or null. The caller has read the entries. */
const homeHoldingCwd = async (deps: Deps, entries: readonly HomeEntry[], command: CommandText): Promise<CliResult<string | null>> => {
  const folder = await deps.fs.realpath(deps.cwd);
  if (!folder.ok) return folder;
  const holding = projectsOf(entries).filter(({ project }) => isSameOrInside(project, folder.value));
  const candidates = await notGoneOf(deps, holding);
  return homeOfMatch(
    matchFolder(candidates, folder.value),
    `the folder ${folder.value} is in a project of more than one ${places.folder}`,
    command,
  );
};

/** The runs that named the factory folder already. Some commands search for the folder more than once. */
const namedFor = new WeakSet<Deps>();

/** The most clones of the factory list that one search reads. Each one is a git call. */
const MAX_CLONE_READS = 100;

/** The most time that one search takes to read the origins, so a git call that does not end cannot hold the command. */
const CLONE_READS_LIMIT_MS = 5_000;

/** The git folder at the end of a path: git takes it as the repo that holds it. */
const GIT_FOLDER_END = /\/\.git\/*$/;

/** What an origin names, as a text to compare: a folder of this machine by its key, which starts with a slash, or else the repo of a host. */
const sourceOf = async (deps: Deps, repo: string, origin: string): Promise<string> => {
  const target = parseCloneUrl(origin);
  if (target.kind === 'remote') return repoKeyOf(origin);
  const path = target.kind === 'file' ? target.path : origin;
  return folderKeyOf(deps, resolve(repo, path.replace(GIT_FOLDER_END, '')));
};

/** The time that is left of a search, or 0 when the clock went back. */
const timeLeft = (deps: Deps, start: number): number => {
  const spent = deps.now().getTime() - start;
  return spent < 0 ? 0 : Math.max(0, CLONE_READS_LIMIT_MS - spent);
};

/** The homes with a clone of one of the sources, and the first clone of another home that the search did not read, or null. */
const readClones = async (
  deps: Deps, projects: readonly IndexedProject[], sources: readonly string[], start: number,
): Promise<{ readonly homes: readonly string[]; readonly unread: string | null }> => {
  const homes = new Set<string>();
  const unread: IndexedProject[] = [];
  let reads = 0;
  for (const candidate of projects) {
    const { home, project } = candidate;
    if (homes.has(home)) continue;
    const own = await deps.fs.stat(join(project, GIT_ENTRY));
    if (own.ok && own.value === null) continue;
    const left = timeLeft(deps, start);
    if (!own.ok || reads >= MAX_CLONE_READS || left === 0) {
      unread.push(candidate);
      continue;
    }
    reads += 1;
    const origin = await readOwnOrigin(deps, project, left);
    if (!origin.ok) unread.push(candidate);
    else if (origin.value !== null && sources.includes(await sourceOf(deps, project, origin.value))) homes.add(home);
  }
  return { homes: [...homes], unread: unread.find(({ home }) => !homes.has(home))?.project ?? null };
};

/**
 * The home with a clone of the repo that the current folder belongs to, or null. `init` clones each project into the factory folder,
 * so the folder that the project came from is outside it. A clone matches when both origins name the same repo, or when its origin
 * is the path of `repo`. The search chooses a home only when no other home can match: a clone that it did not read is an error, also when
 * its home cannot be checked.
 */
const homeOfClone = async (
  deps: Deps,
  entries: readonly HomeEntry[],
  repo: string,
  command: CommandText,
): Promise<CliResult<string | null>> => {
  const start = deps.now().getTime();
  const origin = await readOwnOrigin(deps, repo, CLONE_READS_LIMIT_MS);
  if (!origin.ok) return ok(null);
  const sources = [await folderKeyOf(deps, repo), ...(origin.value === null ? [] : [await sourceOf(deps, repo, origin.value)])];
  const { homes, unread } = await readClones(deps, projectsOf(await withoutGoneHomes(deps, entries)), sources, start);
  const [home] = homes;
  if (home === undefined) return ok(null);
  return homes.length === 1 && unread !== null
    ? usageError(
        `the git repo ${repo} is a project of the ${places.folder} ${home}, but the origin of ${unread} was not read, so another ` +
          `${places.folder} can have it too`,
        chooseHomeHint(command),
      )
    : homeOfMatch(matchOfHomes(homes), `the git repo ${repo} is a project of more than one ${places.folder}`, command);
};

/**
 * The home of a listed project whose git folder is the common git folder of the current folder, or null. The current folder is then
 * a git work tree of the project that lies outside it, for example a work tree that `git worktree add` made. A project counts when
 * the common git folder is its own `.git` folder, so this check is one git call on the current folder and no call on a project. When
 * no project counts, a clone of the repo decides (`homeOfClone`), and the command names that factory in one line.
 */
const homeOfRepo = async (deps: Deps, entries: readonly HomeEntry[], command: CommandText): Promise<CliResult<string | null>> => {
  const projects = projectsOf(entries);
  if (projects.length === 0) return ok(null);
  const common = await currentCommonDir(deps);
  if (common === null) return ok(null);
  const real = await realPathOf(deps, common);
  if (!real.ok) return real;
  if (basename(real.value) !== GIT_ENTRY) return ok(null);
  const repo = dirname(real.value);
  const candidates = await notGoneOf(
    deps,
    projects.filter(({ project }) => comparable(deps, project) === comparable(deps, repo)),
  );
  const listed = homeOfMatch(
    matchOfHomes(candidates.map(({ home }) => home)),
    `the git repo ${repo} belongs to a project of more than one ${places.folder}`,
    command,
  );
  if (!listed.ok || listed.value !== null) return listed;
  const cloned = await homeOfClone(deps, entries, repo, command);
  if (cloned.ok && cloned.value !== null && !namedFor.has(deps)) {
    namedFor.add(deps);
    deps.warn(`This folder is a project of the ${places.folder} ${cloned.value}. The command uses that ${program}.`);
  }
  return cloned;
};

/** The homes of the factory list that still hold their config file, or none when the list cannot be read. */
export const presentHomes = async (deps: Deps): Promise<readonly string[]> => {
  const path = indexPathOf(deps);
  const entries = path === null ? ok([]) : await readHomeIndex(deps, path);
  const homes: string[] = [];
  for (const entry of entries.ok ? entries.value : []) {
    const home = entry[homeIndex.keys.home];
    if (await homeExists(deps, home)) homes.push(home);
  }
  return homes;
};

/**
 * The node home whose project holds the current folder, or null when no entry does. When no project holds the folder, the home
 * whose project has the same git repo as the folder (a work tree of the project outside it), and then the home with a clone of that
 * repo. A home that is gone is ignored.
 * An index that cannot be read, and a tie between two homes, are errors that name the file or the homes.
 * `command` is the command that runs: the remedy line of an error names it.
 */
export const findHomeInIndex = async (deps: Deps, command: CommandText): Promise<CliResult<string | null>> => {
  const entries = await readEntries(deps, command);
  if (!entries.ok || entries.value === null) return entries.ok ? ok(null) : entries;
  const holding = await homeHoldingCwd(deps, entries.value, command);
  if (!holding.ok || holding.value !== null) return holding;
  return homeOfRepo(deps, entries.value, command);
};
