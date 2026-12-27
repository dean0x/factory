import { basename, dirname, join, resolve } from 'node:path';
import { failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { hasLocalFile } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { currentWorkTreeTop, listRepoChildren, type SkippedFolder } from '../core/git.js';
import { readHomeIndex, type HomeEntry } from '../core/home-index.js';
import { ok, type Err } from '../core/result.js';
import { commands, commandText, dirs, files, flags, flagText, places, program, roles } from '../names.js';
import { layoutOf } from '../state/layout.js';

export interface HomeChoice {
  readonly home: string;
  /**
   * The git work trees that the command found and that become the first projects: the work tree that the command
   * runs in, or each repo of a workspace folder. Empty when the home is not proposed.
   */
  readonly found: readonly string[];
  /** The folders of a workspace folder that are one more checkout of a repo in `found`. */
  readonly skipped: readonly SkippedFolder[];
  /** True when a workspace folder holds more entries than the scan reads. */
  readonly truncated: boolean;
  /** What the home is for `init`. */
  readonly kind: FolderKind;
}

const NOT_PROPOSED = { found: [], skipped: [], truncated: false } as const;

/**
 * What a folder is for `init`. `received`: it holds `factory.yaml` and no local file, so a factory arrived in it. `both`:
 * it holds both config files, so a factory is there already. `other`: it holds no `factory.yaml`; `checkHomeIsNew` decides
 * what happens then.
 */
export type FolderKind = 'received' | 'both' | 'other';

/** The kind of a folder. A local file counts as present when its path is any kind of entry. */
export const folderKindOf = async (deps: Deps, folder: string): Promise<CliResult<FolderKind>> => {
  const layout = layoutOf(folder);
  const config = await deps.fs.stat(layout.configFile);
  if (!config.ok) return config;
  if (config.value !== 'file') return ok('other');
  const local = await deps.fs.stat(layout.localConfigFile);
  if (!local.ok) return local;
  return ok(local.value === null ? 'received' : 'both');
};

/** The name of the home beside a folder: `<folder name>-factory`. */
const proposedName = (folder: string): string | null => {
  const name = basename(folder);
  return name === '' ? null : `${name}-${program}`;
};

export const nodeExists = (home: string): CliResult<never> =>
  failure(
    `${files.config} already exists in ${home}`,
    `That folder is already a ${roles.node}. Run "${commandText(commands.doctor)}".`,
  );

/** A path that `init` must make is there already, so `init` stops and does not replace it. */
export const alreadyThere = (name: string, home: string): Err<CliError> =>
  failure(
    `${name} already exists in ${home}`,
    `Move it away, or use another folder. Then run "${commandText(commands.init)}" again.`,
  );

/** The folder holds no node: no config file and no state folder. */
export const checkHomeIsNew = async (deps: Deps, home: string): Promise<CliResult<void>> => {
  const layout = layoutOf(home);
  const configKind = await deps.fs.stat(layout.configFile);
  if (!configKind.ok) return configKind;
  if (configKind.value !== null) return nodeExists(home);
  // A local file with no shared file next to it is not ours to replace: it can hold values of a person.
  const local = await hasLocalFile(deps, home);
  if (!local.ok) return local;
  if (local.value) return alreadyThere(files.localConfig, home);
  const stateKind = await deps.fs.stat(layout.stateDir);
  if (!stateKind.ok) return stateKind;
  return stateKind.value === null ? ok(undefined) : alreadyThere(dirs.state, home);
};

/** The entries of the factory list. An unreadable list stops `init` before a clone, because its last step writes the list. */
export const readFactoryList = async (deps: Deps, indexPath: string): Promise<CliResult<readonly HomeEntry[]>> => {
  const entries = await readHomeIndex(deps, indexPath);
  return entries.ok
    ? entries
    : failure(
        `the ${places.list} ${indexPath} cannot be read: ${entries.error}`,
        `Fix or remove that file, then run "${commandText(commands.init)}" again.`,
      );
};

/**
 * Choose the node home. The home flag wins. Else, in a git work tree, the proposal is a folder beside the work tree;
 * a work tree whose top holds `factory.yaml` is a factory that is there already, and the top is the home. The kind says
 * which: `received` with no local file, `both` with a local file. Else, in a folder that holds `factory.yaml`, that
 * folder is the home, with the same two kinds. Else, in a folder that holds git repos one level down, the proposal is a
 * folder inside it, and each repo is a project.
 * Else the home is the current folder.
 */
export const chooseHome = async (
  deps: Deps,
  options: { readonly home: string | undefined },
): Promise<CliResult<HomeChoice>> => {
  const named = options.home === undefined ? undefined : resolve(deps.cwd, options.home);
  if (named !== undefined) {
    const kind = await folderKindOf(deps, named);
    return kind.ok ? ok({ home: named, ...NOT_PROPOSED, kind: kind.value }) : kind;
  }
  const refuse = (folder: string): CliResult<never> =>
    usageError(
      `cannot make a name for the ${places.folder} from the folder ${folder}`,
      `Run "${commandText(commands.init)}" again with ${flagText(flags.home)} DIR.`,
    );

  const top = await currentWorkTreeTop(deps);
  if (top !== null) {
    const kind = await folderKindOf(deps, top);
    if (!kind.ok) return kind;
    if (kind.value !== 'other') return ok({ home: top, ...NOT_PROPOSED, kind: kind.value });
    const known = await checkHomeIsNew(deps, top);
    if (!known.ok) return known;
    const name = proposedName(top);
    if (name === null) return refuse(top);
    return ok({ home: join(dirname(top), name), found: [top], skipped: [], truncated: false, kind: 'other' });
  }

  const folder = resolve(deps.cwd);
  const folderKind = await folderKindOf(deps, folder);
  if (!folderKind.ok) return folderKind;
  if (folderKind.value !== 'other') return ok({ home: folder, ...NOT_PROPOSED, kind: folderKind.value });
  const own = await checkHomeIsNew(deps, folder);
  if (!own.ok) return own;
  const scan = await listRepoChildren(deps, folder);
  if (!scan.ok) return scan;
  if (scan.value.repos.length === 0) return ok({ home: folder, ...NOT_PROPOSED, kind: 'other' });
  const name = proposedName(folder);
  if (name === null) return refuse(folder);
  const { repos, skipped, truncated } = scan.value;
  return ok({ home: join(folder, name), found: repos, skipped, truncated, kind: 'other' });
};
