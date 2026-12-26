import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failure, safetyRefusal, withErrorFacts, type CliResult } from '../cli/errors.js';
import { isRecord } from '../migrate/inspect.js';
import {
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
import { comparable, isSameOrInside, isWrittenInside, realPathOf, requireOutsideSettings, userClaudeFolderOf } from './paths.js';
import { userStatePlaceOf } from './private-file.js';
import { err, ok } from './result.js';
import { requireNoLinks } from './root-paths.js';
import { writeInFolder } from './safe-write.js';

/**
 * The write of the last-seen hook and the status line wrapper into the one settings file of a session folder (design 4.6).
 * The target is `<session folder>/.claude/settings.local.json` and nothing else. The writer never touches the user
 * settings folder of Claude Code. It shows each change, and it keeps every setting of the user: in the file, or in a backup.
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
   * For a folder of the user: the hooks of the program in its settings file can be left from a worker that a dismiss removed. So
   * they do not prove that the program wrote the idle value, and a true or false there is a value of the user.
   */
  readonly hooksLeftOver?: true;
}

export interface HookSettingsRequest extends HookSettingsTarget {
  /** True for a dry run: the call checks the target and returns the change. It writes nothing. */
  readonly dryRun: boolean;
  /** Keeps the old text of the file before a write that replaces a value of the user, and gives its path. A failure stops the write. */
  readonly keepOld: (text: string) => Promise<CliResult<string>>;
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
  | { readonly kind: 'in-place'; readonly file: string }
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

/** Check the kind of each part from the session folder down. Refuse a link at any of these parts. */
const checkParts = async (deps: Deps, target: Target, command: string): Promise<CliResult<{ readonly exists: boolean }>> => {
  const parts = [
    { path: target.folder, what: 'the session folder', kind: 'dir', name: 'folder' },
    { path: target.claudeFolder, what: `the ${dirs.claude} folder`, kind: 'dir', name: 'folder' },
    { path: target.file, what: 'the settings file', kind: 'file', name: 'file' },
  ] as const;
  let exists = false;
  for (const part of parts) {
    const found = await deps.fs.lstat(part.path);
    if (!found.ok) return found;
    if (found.value === 'link') {
      return safetyRefusal(
        `cannot write ${target.file}: ${part.what} ${part.path} is a link`,
        `Replace the link with a real ${part.name}. ${again(command)}`,
      );
    }
    if (found.value !== null && found.value !== part.kind) {
      return failure(`cannot write ${target.file}: ${part.path} is not a ${part.name}`);
    }
    if (found.value === null && part.path === target.folder) return failure(`cannot write ${target.file}: ${part.path} is not a folder`);
    if (part.path === target.file) exists = found.value !== null;
  }
  return ok({ exists });
};

/** The real path of the file must be inside the real path of the session folder. The value is the real path of the file. */
const requireInsideSession = async (deps: Deps, target: Target, command: string): Promise<CliResult<string>> => {
  const [folder, file] = [await realPathOf(deps, target.folder), await realPathOf(deps, target.file)];
  if (!folder.ok) return folder;
  if (!file.ok) return file;
  if (isSameOrInside(comparable(deps, folder.value), comparable(deps, file.value))) return ok(file.value);
  return safetyRefusal(
    `cannot write ${target.file}: its real path is outside ${target.folder}`,
    `Use a real folder in the session folder. ${again(command)}`,
  );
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
  /** The keys with a value of the user that the write replaces: a status line, or an idle compaction value that is not a boolean. */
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
  const userFiles = OLD_RULE_USER_FILES.flatMap((name) => userStatePlaceOf(deps, name).path ?? []);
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
    || (target.folderWorker === true && (target.hooksLeftOver === true || !holdsAnyOwnCommand(existing)))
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

/**
 * The checks of the target, then the read of the file. A path in the user settings folder, a link, a real path outside the
 * session folder or a file that is no object stops it. Check the written path before any call on the target.
 */
const readTarget = async (deps: Deps, place: HookSettingsPlace & { readonly home?: string }): Promise<CliResult<TargetRead>> => {
  const target = targetOf(place.folder);
  const written = await requireOutsideSettings(deps, target.file, place.command);
  if (!written.ok) return written;
  const parent = dirname(target.folder);
  if (place.home !== undefined && isWrittenInside(deps, place.home, parent)) {
    const plain = await requireNoLinks(deps, place.home, [parent]);
    if (!plain.ok) return plain;
  }
  const parts = await checkParts(deps, target, place.command);
  if (!parts.ok) return parts;
  const real = await requireInsideSession(deps, target, place.command);
  if (!real.ok) return real;
  const resolved = await requireOutsideSettings(deps, real.value, place.command);
  if (!resolved.ok) return resolved;
  const content = parts.value.exists ? await readSettings(deps, real.value, place.command) : ok(null);
  return content.ok ? ok({ target, content: content.value }) : content;
};

/** The checks of the target, then the change that the own entries make. */
const planChange = async (deps: Deps, request: HookSettingsTarget): Promise<CliResult<Plan>> => {
  const read = await readTarget(deps, request);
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
 * `ensureHookSettings`, so a link is a stop (exit 4) and a file that is not a JSON object is a failure (exit 1). The call writes
 * nothing.
 */
export const holdsOwnHook = async (deps: Deps, place: HookSettingsPlace): Promise<CliResult<boolean>> => {
  const folder = await deps.fs.lstat(place.folder);
  if (!folder.ok) return folder;
  if (folder.value === null) return ok(false);
  const read = await readTarget(deps, place);
  if (!read.ok) return read;
  const { content } = read.value;
  return ok(content !== null && holdsAnyOwnCommand(content.settings));
};

/**
 * Make sure the settings file of the session folder holds the own hooks, the own status line and the wanted idle compaction
 * value, and no Edit rule of an older version. In a folder of the user, each Edit rule stays. The checks of the target come first:
 * a link, a real path outside the session folder
 * or inside the user settings folder is a stop (exit 4), and a file that is not a JSON object is a failure (exit 1) that leaves its
 * bytes. Entries in place need no write. Else the call shows the change with its target and writes it, and every other key stays.
 * Before a write that replaces a value of the user, `keepOld` keeps the old text. When it fails, the file stays as it is. A dry run
 * returns the change and writes nothing. The key that turns every hook off stays as it is, and the outcome names it.
 */
export const ensureHookSettings = async (deps: Deps, request: HookSettingsRequest): Promise<CliResult<HookSettingsOutcome>> => {
  const planned = await planChange(deps, request);
  if (!planned.ok) return planned;
  const { target, text, change } = planned.value;
  const { settings, replaced } = change;
  const facts = { file: target.file, ...(turnsHooksOff(settings) ? { hooksOff: true as const } : {}) };
  if (change.lines.length === 0) return ok({ kind: 'in-place', ...facts });
  const shown = shownChange(target.file, change.lines);
  if (request.dryRun) return ok({ kind: 'would-write', ...facts, change: shown });
  deps.warn(shown);
  const info = text === null ? ok(null) : await deps.fs.statInfo(target.file);
  if (!info.ok) return info;
  const path = text !== null && replaced.length > 0 ? await request.keepOld(text) : ok(null);
  if (!path.ok) return path;
  // Claude Code can save a permission rule while the backup is made. Do not replace that edit.
  const current = await readTarget(deps, request);
  const write = async (): Promise<CliResult<void>> => {
    if (!current.ok) return current;
    if ((current.value.content?.text ?? null) !== text) {
      return failure(`cannot write ${target.file}: the file changed`, `Check the file. ${again(request.command)}`);
    }
    return writeInFolder(
      deps,
      { parent: target.folder, folder: target.claudeFolder, name: localSettingsFile, mode: info.value?.mode ?? localFileModes.private },
      settingsText(settings),
    );
  };
  const written = await write();
  if (path.value === null) return written.ok ? ok({ kind: 'written', ...facts }) : written;
  if (!written.ok) return err(withErrorFacts(written.error, [`A copy of the file is in ${path.value}.`]));
  return ok({ kind: 'written', ...facts, kept: { path: path.value, replaced } });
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

/** Why a value stays as it is: a later change of the user, the old value is there already, or the old text holds no value of the user. */
export type StayReason = 'changed' | 'already' | 'no-old-value';

/** What the give back does with each of the two values. */
export interface GiveBackValues {
  readonly givenBack: readonly GiveBackKey[];
  readonly stays: readonly { readonly key: GiveBackKey; readonly why: StayReason }[];
}

export interface GiveBackRequest extends HookSettingsPlace {
  /** The node home. */
  readonly home: string;
  /** The value of `session.idle_compaction`: the idle value that the program writes. */
  readonly idleCompaction: boolean;
}

export interface GiveBackPlan extends GiveBackValues {
  /** The text that the plan read. */
  readonly text: string;
  /** The settings with each old value in its place. Every other key keeps its value and its order. */
  readonly settings: Readonly<Record<string, unknown>>;
}

/** The value that the program writes, and the value of the old text when it is a value of the user. */
const giveBackValue = (
  current: Settings, old: Settings, key: GiveBackKey, written: unknown,
): StayReason | 'give' => {
  if (!Object.hasOwn(old, key) || isDeepStrictEqual(old[key], ownSettingsEntries.statusLine)) return 'no-old-value';
  if (isDeepStrictEqual(current[key], old[key])) return 'already';
  return isDeepStrictEqual(current[key], written) ? 'give' : 'changed';
};

/**
 * What a give back changes in the settings file of the session folder: the status line and the idle compaction value, and each only
 * when the old text holds a value of the user and the file still holds the value that the program writes. The checks of the target
 * are those of a settings write. A folder or a file that is not there, a link, and a file or an old text that is no JSON object are
 * failures or stops. The call writes nothing.
 */
export const planGiveBack = async (
  deps: Deps, request: GiveBackRequest, old: { readonly text: string; readonly file: string },
): Promise<CliResult<GiveBackPlan>> => {
  const read = await readTarget(deps, request);
  if (!read.ok) return read;
  const { target, content } = read.value;
  if (content === null) return failure(`${target.file} is gone`);
  const kept = parseSettings(old.text, old.file, request.command);
  if (!kept.ok) return kept;
  const keys = [
    [claudeSettingKeys.statusLine, ownSettingsEntries.statusLine],
    [claudeSettingKeys.idleCompaction, request.idleCompaction],
  ] as const;
  const found = keys.map(([key, written]) => ({ key, result: giveBackValue(content.settings, kept.value.settings, key, written) }));
  const givenBack = found.filter(({ result }) => result === 'give').map(({ key }) => key);
  return ok({
    text: content.text,
    givenBack,
    stays: found.flatMap(({ key, result }) => (result === 'give' ? [] : [{ key, why: result }])),
    settings: { ...content.settings, ...Object.fromEntries(givenBack.map((key) => [key, kept.value.settings[key]])) },
  });
};

/**
 * Write the values of the plan into the settings file, in a folder that exists, with the mode of the file. The write does not follow
 * a link, and it stops when the text of the file is not the text that the plan read. With no value to give back, nothing is written.
 */
export const writeGiveBack = async (deps: Deps, request: GiveBackRequest, plan: GiveBackPlan): Promise<CliResult<void>> => {
  if (plan.givenBack.length === 0) return ok(undefined);
  const { folder, claudeFolder, file } = targetOf(request.folder);
  const info = await deps.fs.statInfo(file);
  if (!info.ok) return info;
  const mode = info.value?.mode ?? localFileModes.private;
  return writeInFolder(
    deps,
    { parent: folder, folder: claudeFolder, name: localSettingsFile, mode, existingFolder: true },
    `${JSON.stringify(plan.settings, null, 2)}\n`,
    async (temporary) => {
      const exact = await deps.fs.chmod(temporary, mode);
      if (!exact.ok) return exact;
      const current = await readTarget(deps, request);
      if (!current.ok) return current;
      return current.value.content?.text === plan.text
        ? ok(undefined)
        : failure(`cannot write ${file}: the file changed`, `Check the file. ${again(request.command)}`);
    },
  );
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

export interface ReturnPlan extends Pick<Undone, 'givenBack' | 'stays'> {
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
  deps: Deps, request: ReturnRequest, before: BeforeFactory, written: { readonly sha256: string; readonly idle: boolean },
): Promise<CliResult<ReturnPlan>> => {
  const read = await readTarget(deps, request);
  if (!read.ok) return read;
  const { target, content } = read.value;
  const claude = await deps.fs.lstat(target.claudeFolder);
  if (!claude.ok) return claude;
  const removeFolder = before.kind === 'no-file' && before.madeFolder && claude.value !== null;
  const nothing = { write: null, remove: false, removeFolder: false };
  if (content === null) {
    const none = { ...nothing, givenBack: [], stays: [], present: null };
    return ok(before.kind === 'text' ? { ...none, state: 'deleted' } : { ...none, state: 'as-before', removeFolder });
  }
  const old = before.kind === 'text' ? parseSettings(before.text, before.file, request.command) : ok({ text: '', settings: NO_SETTINGS });
  if (!old.ok) return old;
  const { settings, givenBack, stays } = withoutOwnEntries(content.settings, old.value.settings, written.idle);
  const facts = { present: content.text, givenBack, stays };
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

/** What a return did with the folder `.claude`: it is removed, or why it stays, when the plan asked to remove it. */
export interface ReturnDone {
  readonly folderRemoved: boolean;
  readonly folderStays: string | null;
}

/**
 * Do the change of a return plan. The text of the file is read again and compared directly before the write and before the remove,
 * and a link stops the call. A write keeps the mode of the file. The folder `.claude` goes only with a call that fails for a folder
 * with content, so nothing in it can go.
 */
export const applySettingsReturn = async (deps: Deps, request: ReturnRequest, plan: ReturnPlan): Promise<CliResult<ReturnDone>> => {
  const { folder, claudeFolder, file } = targetOf(request.folder);
  const unchanged = async (): Promise<CliResult<void>> => {
    const current = await readTarget(deps, request);
    if (!current.ok) return current;
    return (current.value.content?.text ?? null) === plan.present
      ? ok(undefined)
      : failure(`cannot write ${file}: the file changed`, `Check the file. ${again(request.command)}`);
  };
  if (plan.write !== null) {
    const info = await deps.fs.statInfo(file);
    if (!info.ok) return info;
    const mode = info.value?.mode ?? localFileModes.private;
    const written = await writeInFolder(
      deps,
      { parent: folder, folder: claudeFolder, name: localSettingsFile, mode, existingFolder: true },
      plan.write,
      async (temporary) => {
        const exact = await deps.fs.chmod(temporary, mode);
        return exact.ok ? unchanged() : exact;
      },
    );
    if (!written.ok) return written;
  }
  if (plan.remove) {
    const same = await unchanged();
    const removed = same.ok ? await deps.fs.removeFile(file) : same;
    if (!removed.ok) return removed;
  }
  if (!plan.removeFolder) return ok({ folderRemoved: false, folderStays: null });
  // The check of the parts again: no link can stand in the path of the folder that goes.
  const checked = await readTarget(deps, request);
  if (!checked.ok) return checked;
  const emptied = await deps.fs.removeEmptyDir(claudeFolder);
  return ok(emptied.ok ? { folderRemoved: true, folderStays: null } : { folderRemoved: false, folderStays: emptied.error.message });
};

/**
 * The check for a command that writes or stops something before it writes the settings file: the checks of the target and of the
 * file, so that a fault stops the command before its first change. The session folder may not exist yet: then only its written path
 * is checked. The call writes nothing.
 */
export const requireHookTarget = async (deps: Deps, request: HookSettingsTarget): Promise<CliResult<void>> => {
  const target = targetOf(request.folder);
  const written = await requireOutsideSettings(deps, target.file, request.command);
  if (!written.ok) return written;
  const folder = await deps.fs.lstat(request.folder);
  if (!folder.ok) return folder;
  if (folder.value === null) return ok(undefined);
  const planned = await planChange(deps, request);
  return planned.ok ? ok(undefined) : planned;
};

/** The remedy for a fault of a file that the last commit of a clone holds. */
const fixInRepo = (command: string): string => `Fix it in the repo of the project, and commit the change. ${again(command)}`;

/**
 * As `requireHookTarget`, for a work copy that does not exist yet: the check reads the settings file that a checkout of the last
 * commit of `clone` puts there. A link is a stop (exit 4). Another kind, a file that is too large and a file that is no settings
 * object are failures (exit 1).
 */
export const requireCheckoutSettings = async (deps: Deps, clone: string, request: HookSettingsTarget): Promise<CliResult<void>> => {
  const { command } = request;
  const { file } = targetOf(request.folder);
  const outside = await requireOutsideSettings(deps, file, command);
  if (!outside.ok) return outside;
  const refused = (path: string, fault: string): string => `cannot write ${file}: ${path} in the last commit of ${clone} ${fault}`;
  const folders = await headEntriesAt(deps, clone, dirs.claude);
  if (!folders.ok) return folders;
  const folder = folders.value.find((entry) => entry.path === dirs.claude);
  if (folder === undefined) return ok(undefined);
  if (folder.mode === LINK_MODE) return safetyRefusal(refused(dirs.claude, 'is a link'), fixInRepo(command));
  if (folder.kind !== 'tree') return failure(refused(dirs.claude, 'is not a folder'), fixInRepo(command));
  const path = `${dirs.claude}/${localSettingsFile}`;
  const entries = await headEntriesAt(deps, clone, path);
  if (!entries.ok) return entries;
  const entry = entries.value.find((candidate) => candidate.path === path);
  if (entry === undefined) return ok(undefined);
  if (entry.mode === LINK_MODE) return safetyRefusal(refused(path, 'is a link'), fixInRepo(command));
  if (entry.kind !== 'blob' || !isFileMode(entry.mode)) return failure(refused(path, 'is not a file'), fixInRepo(command));
  if (entry.size === null || entry.size > maxFileBytes) return failure(refused(path, `has more than ${maxFileBytes} bytes`), fixInRepo(command));
  const text = await blobTextOf(deps, clone, entry.id);
  if (!text.ok) return text;
  const label = `${path} in the last commit of ${clone}`;
  const content = parseSettings(text.value, label, command);
  const change = content.ok ? await changeOf(deps, content.value.settings, label, request) : content;
  return change.ok ? ok(undefined) : failure(change.error.message, fixInRepo(command));
};
