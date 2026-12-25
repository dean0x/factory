import { guardsFor } from '../guards/registry.js';
import type { Guard, GuardValues } from '../guards/types.js';
import { address, capitalize, files, guardConfigWords, guardKeys, harmMark, keys, program, roles, values } from '../names.js';
import type { RecipeConfig, RecipeEntry, RecipeProject } from '../recipes/index.js';
import {
  CONFIG_SCHEMA_VERSION,
  LOCAL_SCHEMA_VERSION,
  localOf,
  sharedOf,
  type BoardConfig,
  type BoardField,
  type FactoryConfig,
  type LinkConfig,
  type LocalConfig,
  type ProxyConfig,
  type SharedConfig,
  type TrackerConfig,
} from './schema.js';

/** The words that a YAML reader takes for a boolean or a null. */
const YAML_WORDS = /^(?:true|false|null|yes|no|on|off|y|n)$/;

/** A plain scalar when it is safe, else a double-quoted one (JSON strings are valid YAML). */
const scalar = (value: string): string =>
  /^[a-z][a-z0-9-]*$/.test(value) && !YAML_WORDS.test(value) ? value : JSON.stringify(value);

const quoted = (value: string): string => JSON.stringify(value);

const pad = (depth: number): string => '  '.repeat(depth);

const entry = (depth: number, key: string, value: string | number, comment?: string): string =>
  `${pad(depth)}${key}: ${value}${comment === undefined ? '' : `    # ${comment}`}`;

const itemEntry = (depth: number, key: string, value: string): string => `${pad(depth)}- ${key}: ${value}`;

const proxyLines = (proxy: ProxyConfig): string[] => [
  itemEntry(1, keys.proxy.id, scalar(proxy.id)),
  entry(2, keys.proxy.baseUrl, quoted(proxy.base_url)),
  entry(2, keys.proxy.health, quoted(proxy.health)),
  entry(2, keys.proxy.onFail, proxy.on_fail),
];

const gateLines = (depth: number, checks: readonly string[]): string[] =>
  checks.length === 0
    ? [`${pad(depth)}${keys.project.gate}: { ${keys.gate.checks}: [] }`]
    : [
        `${pad(depth)}${keys.project.gate}:`,
        `${pad(depth + 1)}${keys.gate.checks}:`,
        ...checks.map((check) => `${pad(depth + 2)}- ${quoted(check)}`),
      ];

/** The keys of the recipe, as the entry names them. A key with no text value is left out. */
const recipeKeyLines = (recipeEntry: RecipeEntry, project: RecipeProject, depth: number): string[] =>
  recipeEntry.projectKeys.flatMap((key) => {
    const value = project[key];
    return typeof value === 'string' ? [entry(depth, key, scalar(value))] : [];
  });

/** The lines of one project. `depth` is the depth of the list item. The recipe sets its own keys. */
const projectLines = (recipeEntry: RecipeEntry, project: RecipeProject, depth: number): string[] => [
  itemEntry(depth, keys.project.id, scalar(project.id)),
  ...(project.url === undefined ? [] : [entry(depth + 1, keys.project.url, quoted(project.url))]),
  ...(project.repo === undefined ? [] : [entry(depth + 1, keys.project.repo, quoted(project.repo))]),
  entry(depth + 1, keys.project.path, quoted(project.path)),
  ...(project.default_branch === undefined ? [] : [entry(depth + 1, keys.project.defaultBranch, quoted(project.default_branch))]),
  ...recipeKeyLines(recipeEntry, project, depth + 1),
  ...(project.variant === undefined ? [] : [entry(depth + 1, keys.project.variant, project.variant)]),
  ...(project.gate === undefined ? [] : gateLines(depth + 1, project.gate.checks)),
  ...(project.heavy_test === undefined ? [] : [entry(depth + 1, keys.project.heavyTest, quoted(project.heavy_test))]),
];

const section = (depth: number, name: string, items: readonly string[][]): string[] =>
  items.length === 0 ? [`${pad(depth)}${name}: []`] : [`${pad(depth)}${name}:`, ...items.flat()];

const trackerLines = (tracker: TrackerConfig): string[] =>
  tracker.kind === values.trackerLocal
    ? [entry(1, keys.tracker.kind, tracker.kind, 'the items and the decisions stay in the state folder')]
    : [
        entry(1, keys.tracker.kind, tracker.kind),
        entry(1, keys.tracker.items, quoted(tracker.items), 'where the work items live'),
        entry(1, keys.tracker.decisions, quoted(tracker.decisions), `where the decisions of the ${roles.owner} live`),
        entry(1, keys.tracker.watchInterval, tracker.watch_interval),
      ];

/** A token of the `board` block: plain when a YAML reader takes it for a string, else double-quoted. */
const tokenText = (value: string): string =>
  /^[A-Za-z][A-Za-z0-9._-]*$/.test(value) && !YAML_WORDS.test(value.toLowerCase()) ? value : JSON.stringify(value);

const tokenList = (list: readonly string[]): string => `[${list.map(tokenText).join(', ')}]`;

const [valuesKind] = values.boardKinds;

const boardFieldLines = (field: BoardField): string[] => [
  itemEntry(2, keys.boardField.name, tokenText(field.name)),
  entry(3, keys.boardField.target, field.target),
  entry(3, keys.boardField.kind, field.kind),
  ...(field.kind === valuesKind ? [entry(3, keys.boardField.values, tokenList(field.values))] : []),
  entry(3, keys.boardField.required, String(field.required)),
];

const boardFieldsLines = (fields: readonly BoardField[]): string[] =>
  fields.length === 0
    ? [entry(1, keys.board.fields, '[]')]
    : [`${pad(1)}${keys.board.fields}:`, ...fields.flatMap(boardFieldLines)];

/** The `board` block. A key that the block does not hold is left out, so an empty block is `board: {}`. */
const boardLines = (board: BoardConfig): string[] => {
  const lines = [
    ...(board.states === undefined ? [] : [entry(1, keys.board.states, tokenList(board.states))]),
    ...(board.in_progress === undefined ? [] : [entry(1, keys.board.inProgress, tokenText(board.in_progress), 'a declared state')]),
    ...(board.closed === undefined ? [] : [entry(1, keys.board.closed, tokenText(board.closed), 'a declared state')]),
    ...(board.worker_field === undefined
      ? []
      : [entry(1, keys.board.workerField, tokenText(board.worker_field), 'a declared field of an item')]),
    ...(board.fields === undefined ? [] : boardFieldsLines(board.fields)),
  ];
  return lines.length === 0 ? [`${keys.root.board}: {}`] : [`${keys.root.board}:`, ...lines];
};

/** The `recipe` block. The entry of the recipe names the keys that a project holds besides the keys of the core. */
const recipeLines = (recipeEntry: RecipeEntry, recipe: RecipeConfig): string[] => [
  `${keys.root.recipe}:`,
  entry(1, keys.recipe.id, recipe.id),
  entry(1, keys.recipe.variant, recipe.variant, `the default ${roles.variant} for every project`),
  `${pad(1)}# Each project path is relative to this folder.`,
  ...section(1, keys.recipe.projects, recipe.projects.map((project) => projectLines(recipeEntry, project, 2))),
];

const childLines = (link: LinkConfig): string[] => [
  itemEntry(1, keys.link.id, scalar(link.id)),
  entry(2, keys.link.address, quoted(link.address)),
];

const parentLines = (link: LinkConfig | null): string[] =>
  link === null
    ? [`${keys.root.parent}: null`]
    : [
        `${keys.root.parent}:`,
        entry(1, keys.link.id, scalar(link.id)),
        entry(1, keys.link.address, quoted(link.address)),
      ];

const sourceLines = (sources: Readonly<Record<string, string>>): string[] => {
  const rows = Object.entries(sources);
  return rows.length === 0
    ? [`${keys.root.sources}: {}`]
    : [`${keys.root.sources}:`, ...rows.map(([path, source]) => `${pad(1)}${quoted(path)}: ${quoted(source)}`)];
};

const docFolderLines = (folders: Readonly<Record<string, string>>): string[] => {
  const rows = Object.entries(folders);
  return rows.length === 0 ? [] : ['', `${keys.root.docFolders}:`, ...rows.map(([name, path]) => entry(1, name, quoted(path)))];
};

const guardLines = (
  key: typeof guardKeys.local | typeof guardKeys.shared,
  values: GuardValues,
  commentOf: (id: string) => string,
): string[] => {
  const saved = Object.entries(values);
  return saved.length === 0
    ? []
    : ['', `${key}:`, ...saved.map(([id, value]) => entry(1, scalar(id), scalar(value), commentOf(id)))];
};

const localGuardComment = (guard: Guard | undefined): string => {
  if (guard === undefined) return guardConfigWords.localComment;
  return `${guard.harm ? `${harmMark}: ` : ''}${guard.keepsSafe.replace(/\s+/g, ' ')}`;
};

/** The text of the shared file, with comments. Git tracks the file, and it travels to every machine. */
export const renderSharedConfig = (shared: SharedConfig): string => {
  const { core, recipe, entry: recipeEntry } = shared;
  const lines: string[] = [
    `# ${files.config}: the shared configuration of this ${roles.node}. Git tracks it, and it goes to every machine.`,
    `# Do not put keys, tokens or passwords here. What is personal or true for one machine only is in ${files.localConfig}.`,
    entry(0, keys.root.schema, CONFIG_SCHEMA_VERSION),
    '',
    `${keys.root.node}:`,
    entry(1, keys.node.id, scalar(core.node.id), 'also the name of the tmux session'),
    entry(1, keys.node.layer, core.node.layer, `the layer sets the role: layer 1 is the ${roles.coordinator} of the ${roles.worker}s`),
    '',
    `${keys.root.session}:`,
    entry(1, keys.session.permissionMode, core.session.permission_mode, 'the only accepted value'),
    entry(1, keys.session.agent, scalar(core.session.agent), 'the only accepted value'),
    entry(1, keys.session.effort, core.session.effort),
    entry(1, keys.session.model, scalar(core.session.model)),
    `${pad(1)}# The idle rule of Claude Code: about one hour with no turn, at a large context. It is not ${keys.root.limits}.${keys.limits.idleAfter}.`,
    `${pad(1)}# false keeps the full context, so the first turn after a long wait rebuilds the prompt cache.`,
    `${pad(1)}# A change applies at the next session start.`,
    entry(1, keys.session.idleCompaction, String(core.session.idle_compaction)),
    '',
    `${keys.root.limits}:`,
    entry(1, keys.limits.memoryFreeMinPct, core.limits.memory_free_min_pct),
    entry(1, keys.limits.diskFreeMinGb, core.limits.disk_free_min_gb),
    entry(
      1,
      keys.limits.loadMax,
      typeof core.limits.load_max === 'number' ? core.limits.load_max : values.loadCpuCount,
    ),
    entry(1, keys.limits.contextPreparePct, core.limits.context_prepare_pct),
    entry(1, keys.limits.contextMaxPct, core.limits.context_max_pct),
    entry(
      1,
      keys.limits.idleAfter,
      core.limits.idle_after,
      `from 1m to 24h: a ${roles.worker} at its prompt with no event for this time is idle`,
    ),
    '',
    `${keys.root.tracker}:`,
    ...trackerLines(core.tracker),
    '',
    ...(core.board === undefined ? [] : [...boardLines(core.board), '']),
    ...recipeLines(recipeEntry, recipe),
    ...guardLines(guardKeys.shared, core.shared_guards, () => guardConfigWords.sharedComment),
  ];
  return `${lines.join('\n')}\n`;
};

/** The text of the local file, with comments. Git ignores the file, and it has mode 600. */
export const renderLocalConfig = (local: LocalConfig, guards: readonly Guard[] = []): string => {
  const workers = Object.entries(local.workers);
  const approval = Object.entries(local.approval);
  const lines: string[] = [
    `# ${files.localConfig}: the configuration of one person on this machine. Git ignores it.`,
    '# People edit this file. Do not put keys, tokens or passwords here.',
    entry(0, keys.root.schema, LOCAL_SCHEMA_VERSION),
    '',
    `${keys.root.owner}:`,
    entry(1, keys.owner.display, quoted(local.owner.display)),
    ...(local.owner.github === undefined ? [] : [entry(1, keys.owner.github, quoted(local.owner.github))]),
    `${pad(1)}# Input that starts with this prefix carries the authority of the ${roles.owner}.`,
    entry(1, keys.owner.prefix, quoted(local.owner.prefix)),
    '',
    `${keys.root.session}:`,
    entry(
      1,
      keys.session.proxy,
      scalar(local.session.proxy),
      `${values.noProxy}, or the id of an entry in ${keys.root.proxies}`,
    ),
    entry(
      1,
      keys.session.statusline,
      local.session.statusline === null ? 'null' : quoted(local.session.statusline),
      `the command of your own status line, or null`,
    ),
    '',
    `# A session uses a proxy only when the config names it. ${capitalize(program)} checks the proxy before each launch.`,
    ...section(0, keys.root.proxies, local.proxies.map(proxyLines)),
    '',
    `# Overrides for single ${roles.worker}s: <${roles.worker} id>: { ${keys.worker.proxy}: ${values.noProxy} }`,
    ...(workers.length === 0
      ? [`${keys.root.workers}: {}`]
      : [
          `${keys.root.workers}:`,
          ...workers.map(
            ([worker, override]) => `${pad(1)}${scalar(worker)}: { ${keys.worker.proxy}: ${scalar(override.proxy)} }`,
          ),
        ]),
    '',
    `# The mode of each approval point of the ${roles.recipe}: ${values.approvalModes.join(' or ')}.`,
    `# A point that is not named waits for the ${roles.owner}.`,
    ...(approval.length === 0
      ? [`${keys.root.approval}: {}`]
      : [`${keys.root.approval}:`, ...approval.map(([point, mode]) => entry(1, scalar(point), mode))]),
    '',
    `# The local folder of a project that has no URL to share, by project path.`,
    ...sourceLines(local.sources),
    ...docFolderLines(local.doc_folders ?? {}),

    '',
    `# The ${roles.node} above this one, or null. The address is a ${address.scheme} address on this machine.`,
    ...parentLines(local.parent),
    '',
    ...section(0, keys.root.children, local.children.map(childLines)),
    ...guardLines(guardKeys.local, local.guards, (id) => localGuardComment(guards.find((guard) => guard.id === id))),
  ];
  return `${lines.join('\n')}\n`;
};

/** The texts of the two config files for a typed config. */
export const renderConfig = (config: FactoryConfig): { readonly shared: string; readonly local: string } => ({
  shared: renderSharedConfig(sharedOf(config)),
  local: renderLocalConfig(localOf(config), guardsFor(config.entry)),
});
