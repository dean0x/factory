import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failure, withErrorFacts, type CliResult } from '../cli/errors.js';
import { isRecord } from '../migrate/inspect.js';
import {
  capitalize,
  claudeSettingKeys,
  commandText,
  dirs,
  files,
  hookCommandOf,
  hookNames,
  idleCompactionKeyPath,
  localFileModes,
  localSettingsFile,
  maxFileBytes,
  program,
  settingsCommandType,
  statuslineKeyPath,
  values,
  type HookEvent,
} from '../names.js';
import { sha256Hex } from '../blocks/managed.js';
import { parseJsonText } from '../state/load.js';
import type { Deps } from './deps.js';
import { blobTextOf, headEntriesAt, isFileMode, LINK_MODE } from './git.js';
import { isSameOrInside, isWrittenInside, realPathOf, userClaudeFolderOf } from './paths.js';
import { userStatePathOf } from './private-file.js';
import { err, ok } from './result.js';

/**
 * The write of the last-seen hook and the status line wrapper into the one settings file of a session folder (design 4.6).
 * The target is `<session folder>/.claude/settings.local.json` and nothing else. It shows each change, and it keeps
 * every setting of the user: in the file, or in a backup.
 */

/** One command entry of a settings file: a hook handler or the status line. */
export interface CommandEntry {
  readonly type: typeof settingsCommandType;
  readonly command: string;
}

/** A group of hook handlers, as Claude Code reads it under an event. The matcher is set only for an event of `hookNames.matchers`. */
export interface HookGroup {
  readonly matcher?: string;
  readonly hooks: readonly CommandEntry[];
}

/** The entries that the program writes. */
export interface OwnSettings {
  readonly hooks: Readonly<Record<string, readonly HookGroup[]>>;
  readonly statusLine: CommandEntry;
  /** The value of `session.idle_compaction`: Claude Code compacts an idle session when it is true. */
  readonly idleCompaction: boolean;
}

const commandEntryOf = (command: string): CommandEntry => ({ type: settingsCommandType, command });

const matchers: Readonly<Record<string, string>> = hookNames.matchers;

/** The matcher that the own group of the event must have, or undefined for an event whose own group has none. */
const matcherOf = (event: string): string | undefined => (Object.hasOwn(matchers, event) ? matchers[event] : undefined);

const ownGroupOf = (event: string): HookGroup => {
  const matcher = matcherOf(event);
  return { ...(matcher === undefined ? {} : { matcher }), hooks: [commandEntryOf(hookCommandOf(event))] };
};

/**
 * The entries that every settings file of the program holds, whatever the idle compaction value is: one group with one own
 * command for each event of the fixed list, and the status line wrapper.
 */
const ownBase: Omit<OwnSettings, 'idleCompaction'> = {
  [claudeSettingKeys.hooks]: Object.fromEntries(hookNames.events.map((event) => [event, [ownGroupOf(event)]])),
  [claudeSettingKeys.statusLine]: commandEntryOf(hookCommandOf(hookNames.statusline)),
};

/** The exact entries of the program for an idle compaction value. A new settings file holds these entries and nothing else. */
export const ownSettingsEntriesFor = (idleCompaction: boolean): OwnSettings => ({
  ...ownBase,
  [claudeSettingKeys.idleCompaction]: idleCompaction,
});

/** The own entries with the default idle compaction value. */
export const ownSettingsEntries: OwnSettings = ownSettingsEntriesFor(values.defaultIdleCompaction);

/** The session folder whose settings file a call reads, and the command that a person runs again after a fix. */
interface HookSettingsPlace {
  /** The session folder. The settings file is below it. */
  readonly folder: string;
  /** The command line without the program name. The remedy of a stop names it. */
  readonly command: string;
}

/** What the settings file of a session folder must hold. */
export interface HookSettingsTarget extends HookSettingsPlace {
  /** The node home of the session folder. */
  readonly home: string;
  /** The value of `session.idle_compaction`. The file gets this value in the key `idleCompaction`. */
  readonly idleCompaction: boolean;
  /** A folder of the user: its own permission rules stay. */
  readonly folderWorker?: true;
  /**
   * For a folder of the user: the idle value that the program wrote there, when a record holds it. Another true or false value in
   * the file is then a value of the user.
   */
  readonly writtenIdle?: boolean;
}

/** A write that is about to happen: the text of the file, the new text and the keys whose value of the user it replaces. */
export interface SettingsWrite {
  /** Null when there is no file. */
  readonly old: string | null;
  readonly next: string;
  readonly replaced: readonly string[];
  readonly retry?: true;
}

export interface HookSettingsRequest extends HookSettingsTarget {
  /** True when the write must stay in the real work copy. */
  readonly workCopy?: true;
  /** True when the dry run must skip a file with no hook of this program. */
  readonly onlyWithHooks?: true;
  /** True for a dry run: the call checks the target and returns the change. It writes nothing. */
  readonly dryRun: boolean;
  /**
   * Keeps what a later step needs, before each write. The value is the path of a file that holds the old values, or null when it
   * kept none. A failure stops the write.
   */
  readonly beforeWrite: (write: SettingsWrite) => Promise<CliResult<string | null>>;
}

/** The old text of a settings file: its path, and the keys whose value the write replaced. */
interface KeptSettingsText {
  readonly path: string;
  readonly replaced: readonly string[];
}

/** What the call did: it found the entries in place, or it wrote them. A dry run that finds a change gives its text. */
export type HookSettingsOutcome = {
  /** True when the user turned every hook off in the file (`disableAllHooks`). Absent for another value. */
  readonly hooksOff?: true;
} & (
  | { readonly kind: 'in-place' | 'not-written'; readonly file: string }
  /** `kept` is absent when the write replaced no value of the user. */
  | { readonly kind: 'written'; readonly file: string; readonly kept?: KeptSettingsText }
  | { readonly kind: 'would-write'; readonly file: string; readonly change: string }
);

/** The most characters of an existing status line that the shown change repeats. */
const MAX_SHOWN_CHARS = 120;

interface Target {
  readonly folder: string;
  readonly claudeFolder: string;
  readonly file: string;
}

const targetOf = (folder: string): Target => {
  const root = resolve(folder);
  const claudeFolder = join(root, dirs.claude);
  return { folder: root, claudeFolder, file: join(claudeFolder, localSettingsFile) };
};

/** Resolve an existing link. A link with no target gives null. A path without a link can be new. */
const resolveSettingsLink = async (deps: Deps, path: string): Promise<CliResult<string | null>> => {
  const entry = await deps.fs.lstat(path);
  if (!entry.ok) return entry;
  if (entry.value !== 'link') return realPathOf(deps, path);
  const target = await deps.fs.stat(path);
  if (!target.ok) return target;
  return target.value === null ? ok(null) : deps.fs.realpath(path);
};

/** The real files in a work copy, below the folder path that the caller gave. Null when a link leaves the work copy or has no target. */
const copyTargetOf = async (deps: Deps, folder: string): Promise<CliResult<Target | null>> => {
  const root = await realPathOf(deps, folder);
  if (!root.ok) return root;
  const shown = (path: string): string => join(folder, relative(root.value, path));
  const parent = await resolveSettingsLink(deps, targetOf(root.value).claudeFolder);
  if (!parent.ok) return parent;
  if (parent.value === null || !isSameOrInside(root.value, parent.value)) return ok(null);
  const file = await resolveSettingsLink(deps, join(parent.value, localSettingsFile));
  if (!file.ok) return file;
  return ok(file.value === null || !isSameOrInside(root.value, file.value)
    ? null : { folder, claudeFolder: shown(parent.value), file: shown(file.value) });
};

/** The folder `.claude` and the hook settings file in it, for a session folder: the file that this module reads and writes. */
export const hookSettingsPlaceOf = (folder: string): { readonly claudeFolder: string; readonly file: string } => {
  const { claudeFolder, file } = targetOf(folder);
  return { claudeFolder, file };
};

const clipped = (text: string): string => (text.length > MAX_SHOWN_CHARS ? `${text.slice(0, MAX_SHOWN_CHARS)}...` : text);

const again = (command: string): string => `Then run "${commandText(command)}" again.`;

/** A settings object. */
type Settings = Readonly<Record<string, unknown>>;

const NO_SETTINGS: Settings = {};

/** Check the kind of each part from the session folder down. A link is followed. */
const checkParts = async (deps: Deps, target: Target): Promise<CliResult<{ readonly exists: boolean }>> => {
  const parts = [
    { path: target.folder, kind: 'dir', name: 'folder' },
    { path: target.claudeFolder, kind: 'dir', name: 'folder' },
    { path: target.file, kind: 'file', name: 'file' },
  ] as const;
  let exists = false;
  for (const part of parts) {
    const found = await deps.fs.stat(part.path);
    if (!found.ok) return found;
    if (found.value !== null && found.value !== part.kind) {
      return failure(`cannot write ${target.file}: ${part.path} is not a ${part.name}`);
    }
    if (found.value === null && part.path === target.folder) return failure(`cannot write ${target.file}: ${part.path} is not a folder`);
    if (part.path === target.file) exists = found.value !== null;
  }
  return ok({ exists });
};

/** The text of the settings file, and the settings object that it holds. */
interface FileContent {
  readonly text: string;
  readonly settings: Settings;
}

/** The settings object of the text of a settings file. A text that is not a JSON object is a failure. */
const parseSettings = (text: string, file: string, command: string): CliResult<FileContent> => {
  const parsed = parseJsonText(text);
  if (parsed.ok && isRecord(parsed.value)) return ok({ text, settings: parsed.value });
  return failure(`${file} is not a JSON object`, `Fix the file, or move it away. ${again(command)}`);
};

/** The text and the settings object of the file. A file that is not a JSON object is a failure, and it stays as it is. */
const readSettings = async (deps: Deps, file: string, command: string): Promise<CliResult<FileContent>> => {
  const text = await deps.fs.readTextLimited(file, maxFileBytes, 'fatal');
  return text.ok ? parseSettings(text.value, file, command) : text;
};

/**
 * Whether Claude Code calls the groups of an event only when the matcher of the group fits the notice. The other events call every
 * group, and they ignore the matcher.
 */
const filteredByMatcher: Readonly<Record<HookEvent, boolean>> = {
  SessionStart: true,
  UserPromptSubmit: false,
  Stop: false,
  PreCompact: true,
  Notification: true,
  PreToolUse: true,
};

/** The matchers that fit every notice of an event: no matcher, the empty text and `*`. */
const fitsEveryNotice = (matcher: unknown): boolean => matcher === undefined || matcher === '' || matcher === '*';

/**
 * True when the matcher of a group makes Claude Code call the own command for every notice that the own group covers. For an event
 * whose own group has a matcher, the group must have that matcher. For another event that Claude Code filters by matcher, the group
 * must have a matcher that fits every notice: the same command under a narrower matcher is not called for the other notices.
 */
const matcherCovers = (event: HookEvent, matcher: unknown): boolean => {
  const own = matcherOf(event);
  if (own !== undefined) return matcher === own;
  return !filteredByMatcher[event] || fitsEveryNotice(matcher);
};

/** True when the group holds the own command of the event, under any matcher. */
const holdsOwnCommand = (group: unknown, event: HookEvent): boolean =>
  isRecord(group) &&
  Array.isArray(group['hooks']) &&
  group['hooks'].some((handler) => isRecord(handler) && handler['type'] === settingsCommandType && handler['command'] === hookCommandOf(event));

/** True when the group holds the own command of the event and its matcher covers the notices of the own group. */
const hasOwnCommand = (group: unknown, event: HookEvent): boolean =>
  isRecord(group) && holdsOwnCommand(group, event) && matcherCovers(event, group['matcher']);

interface Change {
  /** The settings after the change. */
  readonly settings: Settings;
  /** One line for each entry that the write adds, replaces or removes. Empty when the entries are in place. */
  readonly lines: readonly string[];
  /**
   * The keys with a value of the user that the write replaces: a status line, an idle compaction value that is not a boolean, and
   * in a folder of the user also a true or false that the program did not write.
   */
  readonly replaced: readonly string[];
}

interface HooksChange {
  readonly hooks: Settings;
  readonly lines: readonly string[];
}

/** The groups of an event in a hooks object: none when the event is absent, and null when the value is not a list. */
const groupsOfEvent = (hooks: Settings, event: string): readonly unknown[] | null => {
  const groups: unknown = Object.hasOwn(hooks, event) ? hooks[event] : [];
  return Array.isArray(groups) ? groups : null;
};

/**
 * The events of the fixed list that no group of the hooks object covers with the own command, in the order of the list, or the
 * first event whose value is not a list. `addHooks` and `missingHookEvents` both use this rule.
 */
const missingEventsIn = (hooks: Settings): { readonly missing: readonly HookEvent[] } | { readonly notList: HookEvent } => {
  const missing: HookEvent[] = [];
  for (const event of hookNames.events) {
    const groups = groupsOfEvent(hooks, event);
    if (groups === null) return { notList: event };
    if (!groups.some((group) => hasOwnCommand(group, event))) missing.push(event);
  }
  return { missing };
};

/** The line of the shown change for an event that gets its own group. An event with a matcher names it. */
const addLineOf = (event: string): string => {
  const matcher = matcherOf(event);
  const added = `${claudeSettingKeys.hooks}.${event}: add the command "${hookCommandOf(event)}"`;
  return matcher === undefined ? added : `${added} for the matcher "${matcher}"`;
};

/** The hooks object with the own group added for each event that has no own command. A shape that is not known is a failure. */
const addHooks = (current: unknown, file: string, command: string): CliResult<HooksChange> => {
  const hint = `Fix the file, or move it away. ${again(command)}`;
  const base = current === undefined ? NO_SETTINGS : current;
  if (!isRecord(base)) return failure(`${file} holds ${claudeSettingKeys.hooks} that is not an object`, hint);
  const found = missingEventsIn(base);
  if ('notList' in found) return failure(`${file} holds ${claudeSettingKeys.hooks}.${found.notList} that is not a list`, hint);
  const hooks: Record<string, unknown> = { ...base };
  for (const event of found.missing) hooks[event] = [...(groupsOfEvent(base, event) ?? []), ownGroupOf(event)];
  return ok({ hooks, lines: found.missing.map(addLineOf) });
};

/**
 * The events of the fixed list that the settings object does not cover with the own command, in the order of the list. For
 * `Notification` the own group must have the own matcher. For `SessionStart`, `PreCompact` and `PreToolUse` the matcher of the own
 * group must be absent, empty or `*`. A shape that is not known (no object, no hooks object, or an event whose
 * value is not a list) counts every event as missing, so a check that needs the events fails closed.
 */
export const missingHookEvents = (settings: unknown): readonly HookEvent[] => {
  const hooks = isRecord(settings) ? settings[claudeSettingKeys.hooks] : undefined;
  if (!isRecord(hooks)) return hookNames.events;
  const found = missingEventsIn(hooks);
  return 'notList' in found ? hookNames.events : found.missing;
};

/** The user files that the old Edit rules name. */
const OLD_RULE_USER_FILES = [files.ownerRecords, files.ownerDecisions, files.guardRecords, files.setupAcceptances, files.applyRecords];

/** An old Edit rule had no form for a path with one of these characters. */
const NO_RULE_PATH = /[\x00-\x1f\x7f*?\[\]{}()\\]/u;

/**
 * The Edit rules that an older version wrote into the deny list of a session folder: one for the written path of each file, and one
 * for its real path when that differs. A real path that can not be read gives no rule.
 */
const oldEditRulesOf = async (deps: Deps, { home, folder }: HookSettingsTarget): Promise<ReadonlySet<string>> => {
  const userFiles = OLD_RULE_USER_FILES.flatMap((name) => userStatePathOf(deps, name) ?? []);
  const written = [resolve(home, files.config), resolve(home, files.localConfig), ...userFiles, hookSettingsPlaceOf(folder).file];
  const userFolder = userClaudeFolderOf(deps);
  const paths = new Set<string>();
  for (const path of written.filter((entry) => !NO_RULE_PATH.test(entry))) {
    paths.add(path);
    if (userFolder !== null && isWrittenInside(deps, userFolder, path)) continue;
    const real = await realPathOf(deps, path);
    if (real.ok && !NO_RULE_PATH.test(real.value)) paths.add(real.value);
  }
  return new Set([...paths].map((path) => `Edit(/${path})`));
};

const withoutKey = (record: Settings, key: string): Settings =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/**
 * The settings with no old Edit rule, and one line for each rule that goes. Every other rule stays, and so does a list of another
 * shape. A list or a permissions object goes only when it is empty after this step.
 */
const removeOldRules = async (deps: Deps, existing: Settings, target: HookSettingsTarget): Promise<Pick<Change, 'settings' | 'lines'>> => {
  const permissions = existing[claudeSettingKeys.permissions];
  const deny = isRecord(permissions) ? permissions[claudeSettingKeys.deny] : undefined;
  if (!isRecord(permissions) || !Array.isArray(deny) || deny.length === 0) return { settings: existing, lines: [] };
  const old = await oldEditRulesOf(deps, target);
  const isOld = (rule: unknown): boolean => typeof rule === 'string' && old.has(rule);
  const stays = deny.filter((rule) => !isOld(rule));
  if (stays.length === deny.length) return { settings: existing, lines: [] };
  const left = stays.length === 0 ? withoutKey(permissions, claudeSettingKeys.deny) : { ...permissions, [claudeSettingKeys.deny]: stays };
  return {
    settings: Object.keys(left).length === 0
      ? withoutKey(existing, claudeSettingKeys.permissions) : { ...existing, [claudeSettingKeys.permissions]: left },
    lines: deny.filter(isOld).map((rule) => `${claudeSettingKeys.permissions}.${claudeSettingKeys.deny}: remove ${rule}`),
  };
};

const shownStatusLine = (value: unknown): string =>
  clipped(isRecord(value) && value['type'] === settingsCommandType && typeof value['command'] === 'string' ? value['command'] : JSON.stringify(value));

/** The line about the status line, or none when the own entry is in place. */
const statusLineLines = (current: unknown): readonly string[] => {
  const own = ownSettingsEntries.statusLine;
  if (isRecord(current) && current['type'] === own.type && current['command'] === own.command) return [];
  const add = `${claudeSettingKeys.statusLine}: set the command "${own.command}"`;
  if (current === undefined) return [add];
  return [
    `${add}, and replace the status line ${shownStatusLine(current)}`,
    `To keep that status line, set ${statuslineKeyPath} in ${files.localConfig} to its command. ${program} runs it and shows its output.`,
  ];
};

/**
 * The line about the idle compaction value, or none when the file holds the wanted boolean. The write always sets a boolean and
 * never removes the key. A value that is not a boolean is never shown: the line says only that it is replaced.
 */
const idleCompactionLines = (current: unknown, wanted: boolean): readonly string[] => {
  if (current === wanted) return [];
  const set = `${claudeSettingKeys.idleCompaction}: set to ${wanted} (${idleCompactionKeyPath} in ${files.config})`;
  if (current === undefined) return [set];
  return [typeof current === 'boolean' ? `${set}, and replace the value ${current}` : `${set}, and replace a value that is not true or false`];
};

/**
 * The settings with the own entries added and the old Edit rules removed, and the lines that show the change. Every other key stays.
 * In a folder of the user, each Edit rule stays too.
 */
const changeOf = async (deps: Deps, existing: Settings, file: string, target: HookSettingsTarget): Promise<CliResult<Change>> => {
  const hooks = addHooks(existing[claudeSettingKeys.hooks], file, target.command);
  if (!hooks.ok) return hooks;
  const oldStatusLine = existing[claudeSettingKeys.statusLine];
  const oldIdle = existing[claudeSettingKeys.idleCompaction];
  const statusLine = statusLineLines(oldStatusLine);
  const idle = idleCompactionLines(oldIdle, target.idleCompaction);
  const replacesOwnerIdle = oldIdle !== undefined && idle.length > 0 && (
    typeof oldIdle !== 'boolean'
    || (target.folderWorker === true
      && (target.writtenIdle === undefined ? !holdsAnyOwnCommand(existing) : oldIdle !== target.writtenIdle))
  );
  const cleaned = target.folderWorker === true ? { settings: existing, lines: [] } : await removeOldRules(deps, existing, target);
  return ok({
    settings: {
      ...cleaned.settings,
      ...(hooks.value.lines.length === 0 ? {} : { [claudeSettingKeys.hooks]: hooks.value.hooks }),
      ...(statusLine.length === 0 ? {} : { [claudeSettingKeys.statusLine]: ownSettingsEntries.statusLine }),
      ...(idle.length === 0 ? {} : { [claudeSettingKeys.idleCompaction]: target.idleCompaction }),
    },
    lines: [...hooks.value.lines, ...statusLine, ...idle, ...cleaned.lines],
    replaced: [
      ...(statusLine.length === 0 || oldStatusLine === undefined ? [] : [claudeSettingKeys.statusLine]),
      ...(replacesOwnerIdle ? [claudeSettingKeys.idleCompaction] : []),
    ],
  });
};

const shownChange = (file: string, lines: readonly string[]): string =>
  [`This changes the settings of Claude Code in ${file}:`, ...lines.map((line) => `  ${line}`)].join('\n');

/** True when the settings object turns every hook off, so Claude Code calls no hook of the program. */
export const turnsHooksOff = (settings: Settings): boolean => settings[claudeSettingKeys.disableAllHooks] === true;

/** What a call finds: the target, the text of the file, and the change that the own entries make. Nothing is written. */
interface Plan {
  readonly target: Target;
  /** The text that the plan read, or null when there is no file. */
  readonly text: string | null;
  readonly change: Change;
}

/** The target and the content of its settings file, or null when there is no file. */
interface TargetRead {
  readonly target: Target;
  readonly content: FileContent | null;
}

/** The checks of the target, then the read of the file. A part of another kind or a file that is no object stops it. */
const readTarget = async (deps: Deps, place: HookSettingsPlace, target = targetOf(place.folder)): Promise<CliResult<TargetRead>> => {
  const parts = await checkParts(deps, target);
  if (!parts.ok) return parts;
  const content = parts.value.exists ? await readSettings(deps, target.file, place.command) : ok(null);
  return content.ok ? ok({ target, content: content.value }) : content;
};

/** The checks of the target, then the change that the own entries make. */
const planChange = async (deps: Deps, request: HookSettingsTarget, latest?: TargetRead): Promise<CliResult<Plan>> => {
  const read = latest === undefined ? await readTarget(deps, request) : ok(latest);
  if (!read.ok) return read;
  const { target, content } = read.value;
  const change = await changeOf(deps, content === null ? NO_SETTINGS : content.settings, target.file, request);
  return change.ok ? ok({ target, text: content === null ? null : content.text, change: change.value }) : change;
};

/**
 * True when a list of an event of the fixed list holds the own command of that event, under any matcher. An event whose value is
 * not a list holds nothing and does not hide the other events.
 */
export const holdsAnyOwnCommand = (settings: Settings): boolean => {
  const hooks = settings[claudeSettingKeys.hooks];
  return isRecord(hooks) && hookNames.events.some((event) => (groupsOfEvent(hooks, event) ?? []).some((group) => holdsOwnCommand(group, event)));
};

/**
 * True when the settings file of the session folder holds the own command of at least one event of the fixed list, under any
 * matcher, in a list. A session folder that is not there, a settings file that is not there and a file with no own command give
 * false: no hook of the program is there to bring up to date. An event whose value is not a list does not hide the own command of
 * another event: the file gives true, and `ensureHookSettings` then names that event. The checks of the target are those of
 * `ensureHookSettings`, so a file that is not a JSON object is a failure (exit 1). The call writes nothing.
 */
export const holdsOwnHook = async (deps: Deps, place: HookSettingsPlace, target = targetOf(place.folder)): Promise<CliResult<boolean>> => {
  const folder = await deps.fs.stat(target.folder);
  if (!folder.ok) return folder;
  if (folder.value === null) return ok(false);
  const read = await readTarget(deps, place, target);
  if (!read.ok) return read;
  const { content } = read.value;
  return ok(content !== null && holdsAnyOwnCommand(content.settings));
};

const missingLinkLine = async (deps: Deps, file: string, text: string | null): Promise<string | null> => {
  if (text !== null) return null;
  const entry = await deps.fs.lstat(file);
  return entry.ok && entry.value === 'link' ? `${file} is a link with no target. A new file replaces the link.` : null;
};

const SETTINGS_CHECKS = 3;
const warnLatest = (deps: Deps, file: string): void =>
  deps.warn(`${file} changed three times. ${capitalize(program)} keeps the latest text for this change.`);

/**
 * Make sure the settings file of the session folder holds the own hooks, the own status line and the wanted idle compaction
 * value, and no Edit rule of an older version. In a folder of the user, each Edit rule stays. The checks of the target come first:
 * a file that is not a JSON object is a failure (exit 1) that leaves its bytes. Entries in place need no write. Else the call shows the change with its target and writes it, and every other key stays.
 * Before the write, `beforeWrite` keeps what it must. When it fails, the file stays as it is. A dry run returns the change and
 * writes nothing. The key that turns every hook off stays as it is, and the outcome names it.
 */
export const ensureHookSettings = async (deps: Deps, request: HookSettingsRequest): Promise<CliResult<HookSettingsOutcome>> => {
  const place = targetOf(request.folder);
  const skipped = ok({ kind: 'not-written' as const, file: place.file });
  const copy = request.workCopy === true;
  const targetNow = () => copy ? copyTargetOf(deps, place.folder) : Promise.resolve(ok(place));
  const apply = async ({ target, text, change }: Plan, checks: number): Promise<CliResult<HookSettingsOutcome>> => {
    const { file, claudeFolder } = target;
    const { settings, replaced, lines } = change;
    const facts = { file, ...(turnsHooksOff(settings) ? { hooksOff: true as const } : {}) };
    const inPlace = lines.length === 0;
    if (inPlace && checks === SETTINGS_CHECKS) return ok({ kind: 'in-place', ...facts });
    const shown = shownChange(file, lines);
    const link = await missingLinkLine(deps, file, text);
    if (request.dryRun) return ok({ kind: 'would-write', ...facts, change: link === null ? shown : `${shown}\n${link}` });
    const info = text === null ? ok(null) : await deps.fs.statInfo(file);
    if (!info.ok) return info;
    // After a retry, record the current bytes even if they already have the wanted entries.
    const next = inPlace && text !== null ? text : settingsText(settings);
    const keep = () => request.beforeWrite({ old: text, next, replaced, ...(checks < SETTINGS_CHECKS ? { retry: true } : {}) });
    let path = copy ? ok(null) : await keep();
    if (!path.ok) return path;
    const withBackup = <T>(result: CliResult<T>): CliResult<T> =>
      result.ok || !path.ok || path.value === null ? result : err(withErrorFacts(result.error, [`A copy of the file is in ${path.value}.`]));
    const mkdir = () => text === null ? deps.fs.mkdir(claudeFolder) : Promise.resolve(ok(undefined));
    const retarget = async (): Promise<CliResult<HookSettingsOutcome> | null> => {
      const current = await targetNow();
      if (!current.ok) return withBackup(current);
      if (current.value === null) return skipped;
      if (current.value.file === file && current.value.claudeFolder === claudeFolder) return null;
      return checks > 0 ? withBackup(await start(checks - 1)) : skipped;
    };
    if (!copy) {
      const made = await mkdir();
      if (!made.ok) return withBackup(made);
    }
    const now = checks > 0 ? await readTarget(deps, request, target) : ok(null);
    const changed = copy ? await retarget() : null;
    if (changed !== null) return changed;
    if (!now.ok) return withBackup(now);
    if (now.value !== null && (now.value.content?.text ?? null) !== text) {
      const retry = await planChange(deps, request, now.value);
      return withBackup(retry.ok ? await apply(retry.value, checks - 1) : retry);
    }
    if (checks === 0) warnLatest(deps, file);
    if (inPlace) return ok({ kind: 'in-place', ...facts });
    if (copy) {
      path = await keep();
      if (!path.ok) return path;
      const made = await mkdir();
      if (!made.ok) return withBackup(made);
    }
    if (!copy) deps.warn(shown);
    if (link !== null) deps.warn(link);
    const redirected = copy ? await retarget() : null;
    if (redirected !== null) return redirected;
    const written = await deps.fs.writeTextAtomic(file, next, info.value?.mode ?? localFileModes.private);
    if (!written.ok) return withBackup(written);
    if (copy) deps.warn(shown);
    return ok({ kind: 'written', ...facts, ...(path.value === null || replaced.length === 0 ? {} : { kept: { path: path.value, replaced } }) });
  };
  const start = async (checks: number): Promise<CliResult<HookSettingsOutcome>> => {
    const target = await targetNow();
    if (!target.ok) return target;
    if (target.value === null) return skipped;
    if (request.onlyWithHooks === true) {
      const holds = await holdsOwnHook(deps, request, target.value);
      if (!holds.ok) return holds;
      if (!holds.value) return ok({ kind: 'in-place', file: target.value.file });
    }
    const read = await readTarget(deps, request, target.value);
    const planned = read.ok ? await planChange(deps, request, read.value) : read;
    return planned.ok ? apply(planned.value, checks) : planned;
  };
  return start(SETTINGS_CHECKS);
};

/** The keys of the two values of the user that factory replaces. */
export type GiveBackKey = typeof claudeSettingKeys.statusLine | typeof claudeSettingKeys.idleCompaction;

/** True for the same keys, values and order of keys. The layout of a text is not part of it. */
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The groups of one event with no group that a write added: each group that is equal to the own group of the event goes, but as many
 * stay as the old text held.
 */
const withoutOwnGroups = (groups: readonly unknown[], old: readonly unknown[], event: string): readonly unknown[] => {
  const isOwn = (group: unknown): boolean => isDeepStrictEqual(group, ownGroupOf(event));
  const added = new Set(groups.flatMap((group, index) => (isOwn(group) ? [index] : [])).slice(old.filter(isOwn).length));
  return groups.filter((_group, index) => !added.has(index));
};

/**
 * The hooks of a settings object with no group that a write added, or undefined when the hooks object goes. A list or the object
 * goes only when this step empties it and the old settings had none.
 */
const withoutOwnHooks = (present: Settings, old: Settings): unknown => {
  const hooks = present[claudeSettingKeys.hooks];
  const oldHooks = old[claudeSettingKeys.hooks];
  if (!isRecord(hooks)) return hooks;
  const before = isRecord(oldHooks) ? oldHooks : NO_SETTINGS;
  const events: readonly string[] = hookNames.events;
  let removed = false;
  const left = Object.entries(hooks).flatMap(([event, groups]): [string, unknown][] => {
    if (!events.includes(event) || !Array.isArray(groups)) return [[event, groups]];
    const oldGroups = groupsOfEvent(before, event) ?? [];
    const stay = withoutOwnGroups(groups, oldGroups, event);
    if (stay.length === groups.length) return [[event, groups]];
    removed = true;
    return stay.length === 0 && !Object.hasOwn(before, event) ? [] : [[event, stay]];
  });
  if (!removed) return hooks;
  return left.length === 0 && !Object.hasOwn(old, claudeSettingKeys.hooks) ? undefined : Object.fromEntries(left);
};

/** A settings object with no entry of factory, and what became of the two values of the user. */
export interface Undone {
  readonly settings: Readonly<Record<string, unknown>>;
  /** The values of the user that are in their keys again. */
  readonly givenBack: readonly GiveBackKey[];
  /** The values that are not the written one and not the old one: a later change of the user. They stay. */
  readonly stays: readonly GiveBackKey[];
}

/**
 * The settings of a file with each entry removed that a write of factory added, and only while it still has exactly the value of
 * factory. `old` is what the file held before factory, with no key for a file that was not there, and `idle` is the written idle
 * value. A value that factory replaced comes back in its place. Every other key keeps its value and its order.
 */
export const withoutOwnEntries = (present: Settings, old: Settings, idle: boolean): Undone => {
  const hooks = withoutOwnHooks(present, old);
  let settings: Settings = hooks === undefined
    ? withoutKey(present, claudeSettingKeys.hooks)
    : { ...present, ...(Object.hasOwn(present, claudeSettingKeys.hooks) ? { [claudeSettingKeys.hooks]: hooks } : {}) };
  const givenBack: GiveBackKey[] = [];
  const stays: GiveBackKey[] = [];
  const written = [
    [claudeSettingKeys.statusLine, ownSettingsEntries.statusLine],
    [claudeSettingKeys.idleCompaction, idle],
  ] as const;
  for (const [key, value] of written) {
    if (!isDeepStrictEqual(present[key], value)) {
      if (!isDeepStrictEqual(present[key], old[key])) stays.push(key);
    } else if (Object.hasOwn(old, key)) {
      settings = { ...settings, [key]: old[key] };
      if (!isDeepStrictEqual(old[key], value)) givenBack.push(key);
    } else {
      settings = withoutKey(settings, key);
    }
  }
  return { settings, givenBack, stays };
};

/** The text of a settings file as factory writes it. */
const settingsText = (settings: Settings): string => `${JSON.stringify(settings, null, 2)}\n`;

/**
 * What a file holds of the user after somebody else changed it: the text `present` with no entry of factory, when `prior` is what
 * the file held before factory. Null when that is `prior` again, so its bytes stand. A text with no entry of factory keeps its bytes.
 */
export const textAfterUserChange = (
  present: { readonly text: string; readonly file: string }, prior: { readonly text: string; readonly file: string }, idle: boolean,
  command: string,
): CliResult<string | null> => {
  const now = parseSettings(present.text, present.file, command);
  if (!now.ok) return now;
  const before = parseSettings(prior.text, prior.file, command);
  if (!before.ok) return before;
  const { settings } = withoutOwnEntries(now.value.settings, before.value.settings, idle);
  if (sameJson(settings, before.value.settings)) return ok(null);
  return ok(sameJson(settings, now.value.settings) ? present.text : settingsText(settings));
};

/** What the settings file was before factory wrote it: the text of a backup, or no file. */
export type BeforeFactory =
  | { readonly kind: 'text'; readonly text: string; readonly file: string }
  | { readonly kind: 'no-file'; readonly madeFolder: boolean };

/** The settings file that a return works on. */
export interface ReturnRequest extends HookSettingsPlace {
  /** The node home. */
  readonly home: string;
}

/**
 * What the file is after a return: as it was before factory, removed because factory made it, with the later changes of the user
 * in it, or removed by the user.
 */
export type ReturnState = 'as-before' | 'removed' | 'changed' | 'deleted';

interface ReturnSource {
  readonly before: BeforeFactory;
  readonly written: { readonly sha256: string; readonly idle: boolean };
}

export interface ReturnPlan extends Pick<Undone, 'givenBack' | 'stays'> {
  readonly source: ReturnSource;
  readonly state: ReturnState;
  /** The text that the plan read, or null for no file. */
  readonly present: string | null;
  /** The text to write into the file, or null for no write. */
  readonly write: string | null;
  /** Remove the file, which factory made. */
  readonly remove: boolean;
  /** Then remove the folder `.claude`, which factory made, if nothing is in it. */
  readonly removeFolder: boolean;
}

/**
 * What takes factory out of the settings file of a session folder again. `before` is what the file was, and `written` is the hash
 * of the text and the idle value that factory wrote last. A file with that hash gets the old bytes, or goes if there was no file.
 * In another file, only the entries of factory go (`withoutOwnEntries`): a result that is the old settings gets the old bytes, and
 * a file with no entry of factory is not written. A file that factory made and that holds no key goes. A file that the user removed
 * is not made again. The checks of the target are those of a settings write. The call writes nothing.
 */
export const planSettingsReturn = async (
  deps: Deps, request: ReturnRequest, before: BeforeFactory, written: ReturnSource['written'], latest?: TargetRead,
): Promise<CliResult<ReturnPlan>> => {
  const read = latest === undefined ? await readTarget(deps, request) : ok(latest);
  if (!read.ok) return read;
  const source = { before, written };
  const { target, content } = read.value;
  const claude = await deps.fs.stat(target.claudeFolder);
  if (!claude.ok) return claude;
  const removeFolder = before.kind === 'no-file' && before.madeFolder && claude.value !== null;
  const nothing = { write: null, remove: false, removeFolder: false };
  if (content === null) {
    const none = { ...nothing, source, givenBack: [], stays: [], present: null };
    return ok(before.kind === 'text' ? { ...none, state: 'deleted' } : { ...none, state: 'as-before', removeFolder });
  }
  const old = before.kind === 'text' ? parseSettings(before.text, before.file, request.command) : ok({ text: '', settings: NO_SETTINGS });
  if (!old.ok) return old;
  const { settings, givenBack, stays } = withoutOwnEntries(content.settings, old.value.settings, written.idle);
  const facts = { source, present: content.text, givenBack, stays };
  const back: ReturnPlan = before.kind === 'text'
    ? { ...facts, ...nothing, state: 'as-before', write: before.text === content.text ? null : before.text }
    : { ...facts, ...nothing, state: 'removed', remove: true, removeFolder };
  if (sha256Hex(content.text) === written.sha256) return ok(back);
  if (before.kind === 'no-file' && Object.keys(settings).length === 0) return ok(back);
  if (sameJson(settings, content.settings)) {
    const asBefore = before.kind === 'text' && before.text === content.text;
    return ok({ ...facts, ...nothing, state: asBefore ? 'as-before' : 'changed' });
  }
  if (before.kind === 'text' && sameJson(settings, old.value.settings)) return ok(back);
  return ok({ ...facts, ...nothing, state: 'changed', write: settingsText(settings) });
};

/** The plan that the return used, and what it did with the folder `.claude`. */
export interface ReturnDone {
  readonly plan: ReturnPlan;
  readonly folderRemoved: boolean;
  readonly folderStays: string | null;
}

/**
 * Do the change of a return plan. A write keeps the mode of the file. The folder `.claude` goes only with a call that fails for a folder
 * with content, so nothing in it can go.
 */
export const applySettingsReturn = (deps: Deps, request: ReturnRequest, planned: ReturnPlan): Promise<CliResult<ReturnDone>> => {
  const { claudeFolder, file } = targetOf(request.folder);
  const apply = async (plan: ReturnPlan, checks: number): Promise<CliResult<ReturnDone>> => {
    const info = plan.write === null ? ok(null) : await deps.fs.statInfo(file);
    if (!info.ok) return info;
    if (plan.write !== null || plan.remove) {
      if (checks > 0) {
        const now = await readTarget(deps, request);
        if (!now.ok) return now;
        if ((now.value.content?.text ?? null) !== plan.present) {
          const { before, written } = plan.source;
          const retry = await planSettingsReturn(deps, request, before, written, now.value);
          return retry.ok ? apply(retry.value, checks - 1) : retry;
        }
      } else {
        warnLatest(deps, file);
      }
      const changed = plan.write === null
        ? await deps.fs.removeFile(file)
        : await deps.fs.writeTextAtomic(file, plan.write, info.value?.mode ?? localFileModes.private);
      if (!changed.ok) return changed;
    }
    const emptied = plan.removeFolder ? await deps.fs.removeEmptyDir(claudeFolder) : ok(undefined);
    return ok({ plan, folderRemoved: plan.removeFolder && emptied.ok, folderStays: emptied.ok ? null : emptied.error.message });
  };
  return apply(planned, SETTINGS_CHECKS);
};

/**
 * The check for a command that writes or stops something before it writes the settings file: the checks of the target and of the
 * file, so that a fault stops the command before its first change. The session folder may not exist yet: then nothing is
 * checked. The call writes nothing.
 */
export const requireHookTarget = async (deps: Deps, request: HookSettingsTarget): Promise<CliResult<void>> => {
  const folder = await deps.fs.stat(request.folder);
  if (!folder.ok) return folder;
  if (folder.value === null) return ok(undefined);
  const planned = await planChange(deps, request);
  return planned.ok ? ok(undefined) : planned;
};

/** The remedy for a fault of a file that the last commit of a clone holds. */
const fixInRepo = (command: string): string => `Fix it in the repo of the project, and commit the change. ${again(command)}`;

/**
 * As `requireHookTarget`, for a work copy that does not exist yet: the check reads the settings file that a checkout of the last
 * commit of `clone` puts there. A link gets its check after the checkout. Another kind, a file that is too large and a file that is no settings
 * object are failures (exit 1).
 */
export const requireCheckoutSettings = async (deps: Deps, clone: string, request: HookSettingsTarget): Promise<CliResult<void>> => {
  const { command } = request;
  const { file } = targetOf(request.folder);
  const refused = (path: string, fault: string): string => `cannot write ${file}: ${path} in the last commit of ${clone} ${fault}`;
  const folders = await headEntriesAt(deps, clone, dirs.claude);
  if (!folders.ok) return folders;
  const folder = folders.value.find((entry) => entry.path === dirs.claude);
  if (folder === undefined || folder.mode === LINK_MODE) return ok(undefined);
  if (folder.kind !== 'tree') return failure(refused(dirs.claude, 'is not a folder'), fixInRepo(command));
  const path = `${dirs.claude}/${localSettingsFile}`;
  const entries = await headEntriesAt(deps, clone, path);
  if (!entries.ok) return entries;
  const entry = entries.value.find((candidate) => candidate.path === path);
  if (entry === undefined || entry.mode === LINK_MODE) return ok(undefined);
  if (entry.kind !== 'blob' || !isFileMode(entry.mode)) return failure(refused(path, 'is not a file'), fixInRepo(command));
  if (entry.size === null || entry.size > maxFileBytes) return failure(refused(path, `has more than ${maxFileBytes} bytes`), fixInRepo(command));
  const text = await blobTextOf(deps, clone, entry.id);
  if (!text.ok) return text;
  const label = `${path} in the last commit of ${clone}`;
  const content = parseSettings(text.value, label, command);
  const change = content.ok ? await changeOf(deps, content.value.settings, label, request) : content;
  return change.ok ? ok(undefined) : failure(change.error.message, fixInRepo(command));
};
