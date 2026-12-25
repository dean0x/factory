import { basename, join, relative, sep } from 'node:path';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import type { SharedConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ignoredPathsOf, workTreeRootOf, trackedFilesOf, type TrackedList } from '../core/git.js';
import { comparable, isSameOrInside } from '../core/paths.js';
import { describeProjectPathIssue, projectFolderKey, projectPathIssue } from '../core/project-path.js';
import { ok } from '../core/result.js';
import {
  describeTrackedProblems,
  ignoreProbesOf,
  isClaudeSettingsPath,
  isInstructionPath,
  namedItems,
  REMOVE_REMEDY,
  shownPath,
  trackedProblems,
  trackedUnder,
  type TrackedProblem,
} from '../core/root-paths.js';
import {
  address,
  checkIds,
  commands,
  commandText,
  dirs,
  files,
  keys,
  places,
  program,
  reservedRootNames,
  trackedFiles,
} from '../names.js';
import { leftoverTempFolders } from './init-home.js';

/**
 * The checks of the root repo (design 4.4). `doctor` shows the findings as check results. `init` shows them as warnings. `start` and
 * each launch print them and go on, with one exception: a project folder that is not inside the root is a stop (exit 4). A finding
 * has the id of its check, its level, the text, and a remedy line.
 */

export type FindingLevel = 'warn' | 'fail';

export interface RootFinding {
  readonly id: string;
  readonly level: FindingLevel;
  readonly text: string;
  /** The line that names the fix. A warning that has no fix to name has an empty remedy. */
  readonly remedy: string;
  /** True for a missing line of the ignore file. The next `start` adds it (`repairRootIgnore`). */
  readonly startAdds?: true;
}

/** The part of the config that the root checks read. The shared file holds it, so `init` has it before the local file is there. */
type RootConfig = Pick<SharedConfig, typeof keys.root.recipe>;

export interface RootCheckResult {
  readonly id: string;
  readonly level: 'ok' | FindingLevel;
  readonly text: string;
}

/** The bounds of the text scan: the most files that it reads, and the most bytes that it reads from one file. */
export interface TextCaps {
  readonly maxCount: number;
  readonly maxFileBytes: number;
}

/** The most temp folders that the check asks git about. */
const MAX_TEMP_FOLDERS = 16;

const NUL = '\u0000';
const USER_FOLDER_PATH = /(?:^|[^A-Za-z0-9_.-])(?:\/Users\/[^\s/\\]+|\/home\/[^\s/\\]+|[A-Za-z]:\\Users\\[^\s\\]+)/;

const doctorAgain = `run "${commandText(commands.doctor)}"`;

const NOT_VALID = `${files.config} is not valid`;

/** The remedy for a check that git could not finish: git must work in the factory folder again. */
const GIT_REMEDY = `Check that git works in the ${places.folder}, then ${doctorAgain}.`;

/** The remedy for a list of tracked files that is too long to check in full. */
const CAP_REMEDY = `Remove the files that the ${places.folder} does not need from git with "git rm --cached", commit the change, then ${doctorAgain}.`;

const finding = (id: string, level: FindingLevel, text: string, remedy = ''): RootFinding => ({ id, level, text, remedy });

const notChecked = (id: string, reason: string): RootFinding => finding(id, 'warn', `not checked: ${reason}`);

const sentence = (entry: RootFinding): string => (entry.remedy === '' ? `${entry.text}.` : `${entry.text}. ${entry.remedy}`);

const quoted = (line: string): string => `"${line}"`;

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

// ---- The root repo: what git tracks and what git ignores ----

interface RepoScan {
  readonly findings: readonly RootFinding[];
  /** The paths that git tracks, or null when git can not list them. */
  readonly tracked: readonly string[] | null;
  /** True when the list reached its cap. */
  readonly capped: boolean;
}

/** The tracked paths, null when the folder is not the top of a work tree, or the error when git is there and fails. */
const listTracked = async (deps: Deps, home: string): Promise<CliResult<TrackedList | null>> => {
  const root = await workTreeRootOf(deps, home);
  if (!root.ok) return root;
  return root.value ? trackedFilesOf(deps, home) : ok(null);
};

/**
 * The ignore rules. The local file and the state folder are a failure, also when git can not answer for them: a check that
 * did not finish is no pass. The other folders give one warning, also when git can not answer for them.
 */
const scanIgnoreRules = async (
  deps: Deps,
  home: string,
  tracked: readonly string[],
  projectPaths: readonly string[],
): Promise<readonly RootFinding[]> => {
  const id = checkIds.rootRepo;
  const probes = ignoreProbesOf(projectPaths);
  const required = [
    { line: files.localConfig, probe: probes.local },
    { line: `${dirs.state}/`, probe: probes.state },
  ];
  const answer = await ignoredPathsOf(deps, home, [probes.local, probes.state]);
  if (!answer.ok) return [finding(id, 'fail', answer.error.message, GIT_REMEDY)];
  // Git never ignores a path that it tracks. The tracked path is the problem, and it has its own finding.
  const missing = required.filter((entry) => !answer.value.has(entry.probe) && !tracked.includes(entry.probe));

  const temps = await leftoverTempFolders(deps, home);
  const advised = [
    { line: `${dirs.coordinator}/`, probe: probes.coordinator },
    { line: `${dirs.workCopies}/`, probe: probes.workCopies },
    ...projectPaths.map((path, index) => ({ line: `${path}/`, probe: probes.clones[index] ?? join(path, files.claudeMd) })),
    ...(temps.ok ? temps.value.slice(0, MAX_TEMP_FOLDERS) : []).map((folder) => ({
      line: `${basename(folder)}/`,
      probe: join(basename(folder), files.nodeState),
    })),
  ];
  const second = await ignoredPathsOf(deps, home, advised.map((entry) => entry.probe));
  if (!second.ok) return [notChecked(id, second.error.message)];
  const loose = advised.filter((entry) => !second.value.has(entry.probe));

  const lines = missing.map((entry) => entry.line);
  const missingLines = (level: FindingLevel, text: string, remedy: string): RootFinding => ({ ...finding(id, level, text, remedy), startAdds: true });
  return [
    ...(lines.length === 0
      ? []
      : [
          missingLines(
            'fail',
            `git does not ignore ${lines.join(' and ')}, so private data could go out with the next commit`,
            `Add the ${plural(lines.length, 'line', 'lines')} ${lines.map(quoted).join(' and ')} to ${files.gitignore}, then ${doctorAgain} again.`,
          ),
        ]),
    ...(loose.length === 0
      ? []
      : [
          missingLines(
            'warn',
            `git does not ignore ${namedItems(loose.map((entry) => shownPath(entry.line)))}`,
            `Add the ${plural(loose.length, 'line', 'lines')} ${loose.map((entry) => quoted(entry.line)).join(' and ')} to ${files.gitignore}.`,
          ),
        ]),
  ];
};

/** The remedy for a file that git tracks and that can stay in the repo when the person wants it. */
const KEEP_REMEDY = 'Stop tracking them with "git rm --cached", or keep them on purpose.';

/** The remedy for the tracked files that must stay on this machine. The values of a tracked local file can come from another person. */
const privateRemedy = (problems: readonly TrackedProblem[]): string =>
  problems.some((problem) => problem.kind === 'local-file')
    ? `While git tracks ${files.localConfig}, ${program} does not use its status line command and its proxies. ` +
      `First check the values in this file, because they can come from the commit. ${REMOVE_REMEDY}`
    : REMOVE_REMEDY;

const scanRepo = async (deps: Deps, home: string, projectPaths: readonly string[]): Promise<RepoScan> => {
  const id = checkIds.rootRepo;
  const listed = await listTracked(deps, home);
  if (!listed.ok) return { findings: [{ ...notChecked(id, listed.error.message), remedy: GIT_REMEDY }], tracked: null, capped: false };
  if (listed.value === null) {
    return { findings: [notChecked(id, `git cannot list the files that git tracks in ${home}`)], tracked: null, capped: false };
  }
  const { paths: tracked, reachedCap: capped } = listed.value;
  const problems = trackedProblems(tracked, projectPaths);
  const privates = problems.filter((problem) => problem.kind !== 'clone');
  const clones = problems.filter((problem) => problem.kind === 'clone');
  const workCopies = trackedUnder(tracked, dirs.workCopies);
  const covered = new Set([...problems.map((problem) => problem.path), ...workCopies]);
  const shared = tracked.filter((path) => !covered.has(path) && (isInstructionPath(path) || isClaudeSettingsPath(path)));
  const tracks = `the git repo of the ${places.folder} tracks`;
  const findings: readonly RootFinding[] = [
    ...(capped
      ? [{ ...notChecked(id, `${tracks} more than ${trackedFiles.maxCount} files, and ${program} reads only that many`), remedy: CAP_REMEDY }]
      : []),
    ...(privates.length === 0
      ? []
      : [finding(id, 'fail', `${tracks} files that must stay on this machine: ${describeTrackedProblems(privates)}`, privateRemedy(privates))]),
    ...(clones.length === 0 ? [] : [finding(id, 'warn', `${tracks} ${describeTrackedProblems(clones)}`, KEEP_REMEDY)]),
    ...(workCopies.length === 0
      ? []
      : [finding(id, 'warn', `${tracks} ${namedItems(workCopies.map(shownPath))} in the work copies folder`, KEEP_REMEDY)]),
    ...(shared.length === 0
      ? []
      : [
          finding(
            id,
            'warn',
            `${tracks} ${namedItems(shared.map(shownPath))}, an instruction file or a settings file that goes to every receiver of the ${places.folder}`,
            'Stop tracking the file with "git rm --cached", or keep it on purpose.',
          ),
        ]),
    ...(await scanIgnoreRules(deps, home, tracked, projectPaths)),
  ];
  return { findings, tracked, capped };
};

// ---- The tracked text files: file URLs and user folder paths ----

const named = (paths: readonly string[], one: string, many: string): string =>
  `${namedItems(paths)} ${plural(paths.length, one, many)}`;

/**
 * The scan of the tracked text files (design 4.4). It reads at most `caps.maxCount` files and at most `caps.maxFileBytes`
 * bytes of one file, and it names every file that it did not read: a warning, never a gap in silence. A `file` URL and a user folder
 * path are a warning too.
 */
export const scanTrackedTexts = async (
  deps: Deps,
  home: string,
  tracked: readonly string[],
  caps: TextCaps = trackedFiles,
): Promise<readonly RootFinding[]> => {
  const id = checkIds.rootFiles;
  const unread: string[] = tracked.slice(caps.maxCount).map(shownPath);
  const withAddress: string[] = [];
  for (const path of tracked.slice(0, caps.maxCount)) {
    const shown = shownPath(path);
    const absolute = join(home, path);
    const kind = await deps.fs.lstat(absolute);
    if (!kind.ok) {
      unread.push(`${shown} (cannot be read)`);
      continue;
    }
    if (kind.value === 'link') {
      unread.push(`${shown} (a link)`);
      continue;
    }
    if (kind.value !== 'file') continue;
    const info = await deps.fs.statInfo(absolute);
    if (info.ok && info.value !== null && info.value.size > caps.maxFileBytes) {
      unread.push(`${shown} (more than ${caps.maxFileBytes} bytes)`);
      continue;
    }
    const text = await deps.fs.readTextLimited(absolute, caps.maxFileBytes);
    if (!text.ok) {
      unread.push(`${shown} (cannot be read)`);
      continue;
    }
    if (text.value.includes(NUL)) {
      unread.push(`${shown} (binary or UTF-16)`);
      continue;
    }
    if (text.value.toLowerCase().includes(address.scheme) || USER_FOLDER_PATH.test(text.value)) withAddress.push(shown);
  }
  return [
    ...(withAddress.length === 0
      ? []
      : [
          finding(
            id,
            'warn',
            `${named(withAddress, 'holds', 'hold')} a file URL or a user folder path, which does not work on another machine`,
            'Use an address that a host serves, or a path inside the folder, or keep it on purpose.',
          ),
        ]),
    ...(unread.length === 0
      ? []
      : [
          finding(
            id,
            'warn',
            `the check for file URLs and user folder paths did not read ${namedItems(unread)}`,
            'Check them by hand, or remove them from git with "git rm --cached".',
          ),
        ]),
  ];
};

// ---- The project folders ----

const RESERVED_KEYS: ReadonlySet<string> = new Set([...reservedRootNames, dirs.state].map(projectFolderKey));

const projectRemedy = `Use a project folder inside the ${places.folder} that ${program} does not keep for itself, then ${doctorAgain} again.`;

/** A project folder resolves inside the root, and not to the root itself or into a folder that the root keeps. */
const scanProjects = async (deps: Deps, home: string, config: RootConfig | null): Promise<readonly RootFinding[]> => {
  const id = checkIds.projectPaths;
  if (config === null) return [notChecked(id, NOT_VALID)];
  const projects = config.recipe.projects;
  if (projects.length === 0) return [];
  const root = await deps.fs.realpath(home);
  if (!root.ok) return [notChecked(id, root.error.message)];
  const findings: RootFinding[] = [];
  for (const project of projects) {
    const label = `project ${project.id} (${shownPath(project.path)})`;
    const issue = projectPathIssue(project.path);
    if (issue !== null) {
      findings.push(finding(id, 'fail', `${label} ${describeProjectPathIssue(issue)}`, projectRemedy));
      continue;
    }
    const folder = join(home, project.path);
    const kind = await deps.fs.stat(folder);
    if (!kind.ok) {
      findings.push(notChecked(id, kind.error.message));
      continue;
    }
    if (kind.value === null) continue;
    const real = await deps.fs.realpath(folder);
    if (!real.ok) {
      findings.push(notChecked(id, real.error.message));
      continue;
    }
    const [base, target] = [comparable(deps, root.value), comparable(deps, real.value)];
    const first = relative(base, target).split(sep)[0] ?? '';
    if (target === base) {
      findings.push(finding(id, 'fail', `${label} resolves to the ${places.folder} itself`, projectRemedy));
    } else if (!isSameOrInside(base, target)) {
      findings.push(finding(id, 'fail', `${label} resolves outside the ${places.folder}: ${shownPath(real.value)}`, projectRemedy));
    } else if (RESERVED_KEYS.has(projectFolderKey(first))) {
      findings.push(finding(id, 'fail', `${label} resolves into ${shownPath(first)}, a folder that ${program} keeps for itself`, projectRemedy));
    }
  }
  return findings;
};

// ---- The scan, and what doctor and start do with it ----

/**
 * Run every root check. The scan only reads. A config that is not valid gives no project folders, and the checks that need them say so.
 */
export const scanRoot = async (deps: Deps, home: string, config: RootConfig | null): Promise<readonly RootFinding[]> => {
  const projectPaths =
    config === null ? [] : config.recipe.projects.map((project) => project.path).filter((path) => projectPathIssue(path) === null);
  const repo = await scanRepo(deps, home, projectPaths);
  const texts = repo.tracked !== null && !repo.capped ? await scanTrackedTexts(deps, home, repo.tracked) : [];
  const projects = await scanProjects(deps, home, config);
  return [...repo.findings, ...texts, ...projects];
};

const OK_TEXT: Readonly<Record<string, string>> = {
  [checkIds.rootRepo]: `the git repo of the ${places.folder} tracks no path that must stay on this machine, and git ignores ${files.localConfig} and ${dirs.state}/`,
  [checkIds.rootFiles]: 'no tracked text file holds a file URL or a user folder path',
  [checkIds.projectPaths]: `every project folder is inside the ${places.folder}`,
};

const RESULT_ORDER = [checkIds.rootRepo, checkIds.rootFiles, checkIds.projectPaths];

const resultOf = (findings: readonly RootFinding[], id: string): RootCheckResult => {
  const own = findings.filter((entry) => entry.id === id);
  const level = own.some((entry) => entry.level === 'fail') ? 'fail' : own.length > 0 ? 'warn' : 'ok';
  if (own.length > 0) return { id, level, text: own.map(sentence).join(' ') };
  return { id, level, text: OK_TEXT[id] ?? '' };
};

/** One result for each root check, in a fixed order, for `doctor`. */
export const rootCheckResults = (findings: readonly RootFinding[]): readonly RootCheckResult[] =>
  RESULT_ORDER.map((id) => resultOf(findings, id));

/** The findings as the warnings of `init`. It does not change the ignore file, because the next `start` adds the missing lines. */
export const rootWarnings = (findings: readonly RootFinding[]): readonly string[] =>
  findings.map((entry) =>
    entry.startAdds === true
      ? sentence({ ...entry, remedy: `The next "${commandText(commands.start)}" adds the missing lines to ${files.gitignore}.` })
      : sentence(entry),
  );

const isProjectFailure = (entry: RootFinding): boolean => entry.id === checkIds.projectPaths && entry.level === 'fail';

/**
 * Print each finding with its remedy and go on. A project folder that is not inside the root is the one stop (exit 4), because the
 * session gets that folder.
 */
export const reportRoot = (deps: Deps, findings: readonly RootFinding[]): CliResult<void> => {
  for (const entry of findings) if (!isProjectFailure(entry)) deps.warn(sentence(entry));
  const outside = findings.filter(isProjectFailure);
  return outside.length === 0
    ? ok(undefined)
    : safetyRefusal(namedItems(outside.map((entry) => entry.text)), projectRemedy);
};
