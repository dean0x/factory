import { basename, join, relative, sep } from 'node:path';
import { safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ignoredPathsOf, workTreeRootOf, trackedFilesOf, type TrackedList } from '../core/git.js';
import { originOfHome, type Origin } from '../core/home-index.js';
import { comparable, isSameOrInside } from '../core/paths.js';
import { describeProjectPathIssue, projectFolderKey, projectPathIssue } from '../core/project-path.js';
import { ok } from '../core/result.js';
import { guardOn } from '../guards/effective.js';
import {
  describeTrackedProblems,
  ignoreProbesOf,
  isClaudeSettingsPath,
  isInstructionPath,
  namedItems,
  REMOVE_REMEDY,
  requireNoTrackedLinks,
  shownPath,
  TRACKED_CAP_MESSAGE,
  TRACKED_CAP_REMEDY,
  trackedProblems,
  trackedSetOf,
  trackedUnder,
} from '../core/root-paths.js';
import {
  address,
  checkIds,
  commands,
  commandText,
  dirs,
  files,
  guardIds,
  homeIndex,
  places,
  program,
  reservedRootNames,
  trackedFiles,
} from '../names.js';
import { textHasToken } from '../safety/secrets.js';
import { leftoverTempFolders } from './init-home.js';
import { checkRootSetup, checkSetupSet, notListedStop, type SetupCheck } from './setup-check.js';

/**
 * The checks of the root repo (design 4.4): only a security boundary fails, and every other check warns. `doctor` shows the findings as check results, and `start` stops (exit 4) on a
 * failure and prints the warnings. A finding has the id of its check, its level, the text, and a remedy line.
 */

export type FindingLevel = 'warn' | 'fail';

export interface RootFinding {
  readonly id: string;
  readonly level: FindingLevel;
  readonly text: string;
  /** The line that names the fix. A warning that has no fix to name has an empty remedy. */
  readonly remedy: string;
}

export interface RootScan {
  readonly origin: Origin;
  readonly findings: readonly RootFinding[];
  /** What the store of the setup acceptances says about the subject of the acceptance. */
  readonly setup: SetupCheck;
  /** The finding of `findings` that the setup check gave, or null when the check gave none. */
  readonly setupFinding: RootFinding | null;
}

export interface RootCheckResult {
  readonly id: string;
  readonly level: 'ok' | FindingLevel;
  readonly text: string;
}

/** The bounds of the token scan: the most files that it reads, and the most bytes that it reads from one file. */
export interface TextCaps {
  readonly maxCount: number;
  readonly maxFileBytes: number;
}

/** The most failures that the stop of `start` names. The message counts the rest. */
const MAX_NAMED_FAILURES = 3;

/** The most temp folders that the check asks git about. */
const MAX_TEMP_FOLDERS = 16;

const NUL = '\u0000';
const USER_FOLDER_PATH = /(?:^|[^A-Za-z0-9_.-])(?:\/Users\/[^\s/\\]+|\/home\/[^\s/\\]+|[A-Za-z]:\\Users\\[^\s\\]+)/;

const doctorAgain = `run "${commandText(commands.doctor)}"`;

const NOT_VALID = `${files.config} is not valid`;

/** The remedy for a security check that git could not finish: git must work in the factory folder again. */
const GIT_REMEDY = `Check that git works in the ${places.folder}, then ${doctorAgain}.`;

/** The stop for a list of tracked files over its cap on your own factory, and its remedy line. */
const OWN_CAP_MESSAGE = `the list of files that git tracks in the ${places.folder} is too long for ${program} to check in full (the most is ${trackedFiles.maxCount} files)`;
const OWN_CAP_REMEDY = `Remove the files that the ${places.folder} does not need from git with "git rm --cached", commit the change, then ${doctorAgain}.`;

const finding = (id: string, level: FindingLevel, text: string, remedy = ''): RootFinding => ({ id, level, text, remedy });

const notChecked = (id: string, reason: string): RootFinding => finding(id, 'warn', `not checked: ${reason}`);

/** A failure from the error of a core function: its message, and its remedy line or the given one. */
const failureFrom = (id: string, error: CliError, remedy: string): RootFinding =>
  finding(id, 'fail', error.message, error.hint ?? remedy);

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
  /** The check of the files that the owner must accept, or null when a stop before it made the check useless. */
  readonly setup: SetupScan | null;
}

/** The setup check, and the finding that it gave. */
interface SetupScan {
  readonly check: SetupCheck;
  readonly finding: RootFinding | null;
}

/** The tracked paths, null when the folder is not the top of a work tree, or the error when git is there and fails. */
const listTracked = async (deps: Deps, home: string): Promise<CliResult<TrackedList | null>> => {
  const root = await workTreeRootOf(deps, home);
  if (!root.ok) return root;
  return root.value ? trackedFilesOf(deps, home) : ok(null);
};

/**
 * The ignore rules. The local file and the state folder are a stop, also when git can not answer for them: a check that
 * did not finish is no pass. The other folders give one warning, also when git can not answer for them. While the guard of
 * the scan is off, the check does not run.
 */
const scanIgnoreRules = async (
  deps: Deps,
  home: string,
  tracked: readonly string[],
  projectPaths: readonly string[],
): Promise<readonly RootFinding[]> => {
  if (!(await guardOn(deps, guardIds.rootScan))) return [];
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
  return [
    ...(lines.length === 0
      ? []
      : [
          finding(
            id,
            'fail',
            `git does not ignore ${lines.join(' and ')}, so private data could go out with the next commit`,
            `Add the ${plural(lines.length, 'line', 'lines')} ${lines.map(quoted).join(' and ')} to ${files.gitignore}, then ${doctorAgain} again.`,
          ),
        ]),
    ...(loose.length === 0
      ? []
      : [
          finding(
            id,
            'warn',
            `git does not ignore ${namedItems(loose.map((entry) => shownPath(entry.line)))}`,
            `Add the ${plural(loose.length, 'line', 'lines')} ${loose.map((entry) => quoted(entry.line)).join(' and ')} to ${files.gitignore}.`,
          ),
        ]),
  ];
};

/**
 * The finding of a setup check: a failure for every state that is not accepted. A first acceptance and a change are a
 * stop for the commands that start a session or render the setup text, and `doctor` fails with the same line.
 */
const setupScanOf = (check: SetupCheck): SetupScan => ({
  check,
  finding:
    check.kind === 'empty' || check.kind === 'accepted'
      ? null
      : finding(checkIds.rootRepo, 'fail', check.stop.text, check.stop.remedy),
});

/** The stop for a link that a received root tracks. It runs with every guard value: no read or write goes through a link. */
const trackedLinkFinding = async (deps: Deps, home: string, set: readonly string[]): Promise<RootFinding | null> => {
  const linked = await requireNoTrackedLinks(deps, home, set);
  return linked.ok ? null : failureFrom(checkIds.rootRepo, linked.error, `Replace the link with a plain file, then ${doctorAgain}.`);
};

const scanRepo = async (
  deps: Deps,
  home: string,
  origin: Origin,
  projectPaths: readonly string[],
  config: FactoryConfig | null,
): Promise<RepoScan> => {
  const id = checkIds.rootRepo;
  const received = origin === homeIndex.origins.received;
  const listed = await listTracked(deps, home);
  const list = listed.ok ? listed.value : null;
  if (list === null) {
    const stop = notListedStop(home);
    const unlisted = received
      ? finding(id, 'fail', stop.text, stop.remedy)
      : listed.ok
        ? notChecked(id, `git cannot list the files that git tracks in ${home}`)
        : failureFrom(id, listed.error, GIT_REMEDY);
    return { findings: [unlisted], tracked: null, capped: false, setup: null };
  }
  const tracked = list.paths;
  const findings: RootFinding[] = [];
  // A list at its cap is not complete, so the checks of the tracked paths can not finish: a stop on every factory.
  const capStop = list.reachedCap;
  if (capStop) {
    findings.push(
      received ? finding(id, 'fail', TRACKED_CAP_MESSAGE, TRACKED_CAP_REMEDY) : finding(id, 'fail', OWN_CAP_MESSAGE, OWN_CAP_REMEDY),
    );
  }

  const set = trackedSetOf(tracked);
  const linkStop = received && !capStop ? await trackedLinkFinding(deps, home, set) : null;
  if (linkStop !== null) findings.push(linkStop);

  // The checks of the tracked paths follow the guard of the scan. The cap and the link stop above run with every value.
  const checked = await guardOn(deps, guardIds.rootScan);
  const problems = checked ? trackedProblems(tracked, projectPaths) : [];
  const stops = problems.filter((problem) => problem.kind !== 'clone' || received);
  const clones = problems.filter((problem) => problem.kind === 'clone' && !received);
  const workCopies = checked ? trackedUnder(tracked, dirs.workCopies) : [];
  if (stops.length > 0) {
    findings.push(finding(id, 'fail', `the git repo of the ${places.folder} tracks files that must stay on this machine: ${describeTrackedProblems(stops)}`, REMOVE_REMEDY));
  }
  if (clones.length > 0) {
    findings.push(finding(id, 'warn', `the git repo of the ${places.folder} tracks ${describeTrackedProblems(clones)}`, 'Stop tracking them with "git rm --cached", or keep them on purpose.'));
  }
  if (workCopies.length > 0) {
    findings.push(
      finding(
        id,
        'warn',
        `the git repo of the ${places.folder} tracks ${namedItems(workCopies.map(shownPath))} in the work copies folder`,
        'Stop tracking them with "git rm --cached", or keep them on purpose.',
      ),
    );
  }
  if (!received && checked) {
    const covered = new Set([...problems.map((problem) => problem.path), ...workCopies]);
    const shared = tracked.filter((path) => !covered.has(path) && (isInstructionPath(path) || isClaudeSettingsPath(path)));
    if (shared.length > 0) {
      findings.push(
        finding(
          id,
          'warn',
          `the git repo of the ${places.folder} tracks ${namedItems(shared.map(shownPath))}, an instruction file or a settings file that goes to every receiver of the ${places.folder}`,
          'Stop tracking the file with "git rm --cached", or keep it on purpose.',
        ),
      );
    }
  }

  findings.push(...(await scanIgnoreRules(deps, home, tracked, projectPaths)));
  let setup: SetupScan | null = null;
  if (received && !capStop && linkStop === null && stops.length === 0) {
    setup = setupScanOf(await checkSetupSet(deps, { home, set, node: config?.core.node.id ?? null, received }));
    if (setup.finding !== null) findings.push(setup.finding);
  }
  return { findings, tracked, capped: list.reachedCap, setup };
};

// ---- The tracked text files: tokens, file URLs and user folder paths ----

const named = (paths: readonly string[], one: string, many: string): string =>
  `${namedItems(paths)} ${plural(paths.length, one, many)}`;

/**
 * The scan of the tracked text files (design 4.4). It reads at most `caps.maxCount` files and at most `caps.maxFileBytes`
 * bytes of one file, and it names every file that it did not read: a warning, never a gap in silence. A token is a failure
 * while the guard of secrets is on, and the finding names the files and never the value. A scan that finds no token reads no
 * guard value. A `file` URL, a user folder path and a file that the scan did not read are a warning while the guard of the scan
 * is on.
 */
export const scanTrackedTexts = async (
  deps: Deps,
  home: string,
  tracked: readonly string[],
  caps: TextCaps = trackedFiles,
): Promise<readonly RootFinding[]> => {
  const id = checkIds.rootFiles;
  const unread: string[] = tracked.slice(caps.maxCount).map(shownPath);
  const withToken: string[] = [];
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
    if (textHasToken(text.value)) withToken.push(shown);
    if (text.value.toLowerCase().includes(address.scheme) || USER_FOLDER_PATH.test(text.value)) withAddress.push(shown);
  }
  const tokens = withToken.length > 0 && (await guardOn(deps, guardIds.secrets)) ? withToken : [];
  const warned = (withAddress.length > 0 || unread.length > 0) && (await guardOn(deps, guardIds.rootScan));
  const addresses = warned ? withAddress : [];
  const skipped = warned ? unread : [];
  return [
    ...(tokens.length === 0
      ? []
      : [
          finding(
            id,
            'fail',
            `${named(tokens, 'holds', 'hold')} a value that looks like a password or a token`,
            `Remove the value from the file, put it in ${files.localConfig}, then ${doctorAgain}.`,
          ),
        ]),
    ...(addresses.length === 0
      ? []
      : [
          finding(
            id,
            'warn',
            `${named(addresses, 'holds', 'hold')} a file URL or a user folder path, which does not work on another machine`,
            'Use an address that a host serves, or a path inside the folder, or keep it on purpose.',
          ),
        ]),
    ...(skipped.length === 0
      ? []
      : [
          finding(
            id,
            'warn',
            `the scan for tokens did not read ${namedItems(skipped)}`,
            'Check them by hand, or remove them from git with "git rm --cached".',
          ),
        ]),
  ];
};

// ---- The project folders ----

const RESERVED_KEYS: ReadonlySet<string> = new Set([...reservedRootNames, dirs.state].map(projectFolderKey));

const projectRemedy = `Use a project folder inside the ${places.folder} that ${program} does not keep for itself, then ${doctorAgain} again.`;

/** A project folder resolves inside the root, and not to the root itself or into a folder that the root keeps. */
const scanProjects = async (deps: Deps, home: string, config: FactoryConfig | null): Promise<readonly RootFinding[]> => {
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
 * Run every root check. The scan only reads. The origin of the root comes from the factory list, and a root with no entry
 * counts as received. A config that is not valid gives no project folders, and the checks that
 * need them say so.
 */
export const scanRoot = async (deps: Deps, home: string, config: FactoryConfig | null): Promise<RootScan> => {
  const origin = await originOfHome(deps, home);
  const projectPaths =
    config === null ? [] : config.recipe.projects.map((project) => project.path).filter((path) => projectPathIssue(path) === null);
  const repo = await scanRepo(deps, home, origin, projectPaths, config);
  const received = origin === homeIndex.origins.received;
  const texts = repo.tracked !== null && !repo.capped ? await scanTrackedTexts(deps, home, repo.tracked) : [];
  const projects = await scanProjects(deps, home, config);
  // A received root checked its files in the scan of the repo. An own root accepts its setup text, which is there whether
  // git tracks it or not.
  const setup =
    repo.setup ??
    (received
      ? setupScanOf({ kind: 'empty' })
      : setupScanOf(await checkRootSetup(deps, { home, node: config?.core.node.id ?? null, received })));
  return {
    origin,
    findings: [
      ...repo.findings,
      ...(received || setup.finding === null ? [] : [setup.finding]),
      ...texts,
      ...projects,
    ],
    setup: setup.check,
    setupFinding: setup.finding,
  };
};

/**
 * True when the setup acceptance is the only failure. A failure of another check stops first, with every reason named and
 * no question, because an accept step cannot make the run go on.
 */
export const failsOnlyOnSetup = (scan: RootScan): boolean =>
  scan.setupFinding !== null && scan.findings.every((entry) => entry.level !== 'fail' || entry === scan.setupFinding);

/** The scan after the owner accepted the change of the setup: the stop for the setup is gone. */
export const withSetupAccepted = (scan: RootScan): RootScan => ({
  ...scan,
  setup: scan.setup.kind === 'changed' ? { kind: 'accepted', setup: scan.setup.setup } : scan.setup,
  setupFinding: null,
  findings: scan.findings.filter((entry) => entry !== scan.setupFinding),
});

const OK_TEXT: Readonly<Record<string, string>> = {
  [checkIds.rootRepo]: `the git repo of the ${places.folder} tracks no path that must stay on this machine, and git ignores ${files.localConfig} and ${dirs.state}/`,
  [checkIds.rootFiles]: 'no tracked text file holds a token, a file URL or a user folder path',
  [checkIds.projectPaths]: `every project folder is inside the ${places.folder}`,
};

const RESULT_ORDER = [checkIds.rootRepo, checkIds.rootFiles, checkIds.projectPaths];

const resultOf = (scan: RootScan, id: string): RootCheckResult => {
  const own = scan.findings.filter((entry) => entry.id === id);
  const level = own.some((entry) => entry.level === 'fail') ? 'fail' : own.length > 0 ? 'warn' : 'ok';
  if (own.length > 0) return { id, level, text: own.map(sentence).join(' ') };
  return { id, level, text: OK_TEXT[id] ?? '' };
};

/** One result for each root check, in a fixed order, for `doctor`. */
export const rootCheckResults = (scan: RootScan): readonly RootCheckResult[] => RESULT_ORDER.map((id) => resultOf(scan, id));

export const hasRootFailure = (scan: RootScan): boolean => scan.findings.some((entry) => entry.level === 'fail');

/**
 * The stop of `start` (exit 4) for the findings of the root checks: the failures, at most three of them by name, and one line with
 * the distinct remedies. A warning never stops. Nothing starts after a stop.
 */
export const requireRootClean = (scan: RootScan): CliResult<void> => {
  const failures = scan.findings.filter((entry) => entry.level === 'fail');
  if (failures.length === 0) return ok(undefined);
  const shown = failures.slice(0, MAX_NAMED_FAILURES).map((entry) => entry.text);
  const rest = failures.length - shown.length;
  const remedies = [...new Set(failures.map((entry) => entry.remedy).filter((remedy) => remedy !== ''))];
  return safetyRefusal(`${shown.join('; ')}${rest > 0 ? ` and ${rest} more` : ''}`, remedies.join(' '));
};

/** The lines that `start` prints before it acts: each warning with its remedy. */
export const rootNotices = (scan: RootScan): readonly string[] =>
  scan.findings.filter((entry) => entry.level === 'warn').map(sentence);
