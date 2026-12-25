import type { z } from 'zod';
import type { RequestLink } from '../board/contract.js';
import type { RecordedWork, WorkItemLookup, WorkItemQuery } from '../board/record-flow.js';
import type { CliResult } from '../cli/errors.js';
import type { Command } from '../cli/table.js';
import type { Deps } from '../core/deps.js';
import { boardKeys, keys, values, type CommandName, type flags } from '../names.js';
import type { EventFileInput, EventWrite } from '../report/event-file.js';
import type { BlockInput, BlockTemplate } from '../templates/types.js';

/** The mode of an approval point: `owner` or `delegated`. */
export type ApprovalMode = (typeof values.approvalModes)[number];

/** The mode of each approval point, by point id. A point that the map does not name is `owner`. */
export type ApprovalModes = Readonly<Record<string, ApprovalMode>>;

/** A step of the work that needs an approval, as a recipe names it. */
export interface ApprovalPoint {
  readonly id: string;
  readonly label: string;
}

/**
 * One project of the `recipe` block, as the core reads it. A recipe adds keys of its own, and its entry names them in
 * `projectKeys`. The other keys are optional, because a recipe can leave them out.
 */
export interface RecipeProject {
  readonly id: string;
  readonly path: string;
  readonly url?: string | undefined;
  readonly repo?: string | undefined;
  readonly default_branch?: string | undefined;
  readonly variant?: string | undefined;
  readonly gate?: { readonly checks: readonly string[] } | undefined;
  readonly heavy_test?: string | undefined;
  readonly [key: string]: unknown;
}

/** The keys of a project that `init` fills from the clone and its origin. A recipe holds each of them or none. */
export type InitProjectKey =
  | typeof keys.project.url
  | typeof keys.project.repo
  | typeof keys.project.defaultBranch
  | typeof keys.project.gate;

/** The parsed `recipe` block, as the core reads it. */
export interface RecipeConfig {
  readonly id: string;
  readonly variant: string;
  readonly projects: readonly RecipeProject[];
}

/** One entry of the glossary of a recipe. The text holds placeholders such as {{owner}}. */
export interface GlossaryEntry {
  readonly term: string;
  readonly text: string;
}

/** How a recipe sets the role of each layer. */
export interface RecipeRoles {
  /** The name of the role block of a layer, or null when the layer has no role. */
  readonly nameForLayer: (layer: number) => string | null;
  /** The role block of the layer of `input`, or null when the layer has no role. */
  readonly templateFor: (input: BlockInput) => BlockTemplate | null;
  /** The role blocks that a node home can hold in its CLAUDE.md. */
  readonly homeBlockNames: readonly string[];
}

/**
 * How a recipe sets up the board of items. The core holds no word of a recipe: it reads these values.
 * - `queueKey` is the key of the queue in `board.json`. Without it the key is the default of the core (`queueKeyOf`).
 * - `stages` lists the stages of an item, in order. A new item gets the first one. Without it the recipe has no stages.
 * - `flowOnly` maps a stage that only a flow sets to the name of that flow. Each key is a listed stage.
 *   No board command sets such a stage.
 * - `ownerGate` names the review stage, the next stage after approval, and the stage to return to.
 *   Each value is a listed stage.
 */
export interface RecipeBoard {
  readonly queueKey?: string | undefined;
  readonly stages?: readonly string[] | undefined;
  readonly flowOnly?: Readonly<Record<string, string>> | undefined;
  readonly ownerGate?: Readonly<{ stage: string; next: string; back: string }> | undefined;
}

declare const checkedBrand: unique symbol;

/**
 * The result of a check that passed. Only the `check` of a `RecordCheck` makes one, so a value of this type proves that the check
 * of the recipe ran and passed. The core writes only this type into the board (`recordCheckedIn`).
 * - `stage` is the stage that the record sets on the item: a stage of the recipe.
 * - `ref` is the reference that the person typed, as the recipe checked it.
 * - `head` is the value that the item keeps under `boardKeys.mergedPrHead`.
 * - `summary` is one line of facts for the output and for the commit message.
 */
export interface CheckedRecord {
  readonly [checkedBrand]: true;
  readonly stage: string;
  readonly ref: string;
  readonly head: string;
  readonly summary: string;
}

/** What the core gives the check of a recipe. The project comes from the record of the worker that the item names, or from the project flag. */
export interface RecordCheckInput {
  /** The reference as `parseRef` of the same check gave it. */
  readonly ref: string;
  readonly project: RecipeProject;
}

/**
 * The record check of a recipe: how `item record` proves that the work of an item is done, before the board records it. The core
 * keeps the locked write, the queue clean-up, the kept head, the worker binding and the rerun. The recipe keeps what is checked
 * and the words for it.
 * - `point` is the id of the point that a request can link to this record. The recipe must list it.
 * - `summary` is the part of the help of `item` that says what the recipe records.
 * - `refHelp` is the help of the reference flag for this recipe.
 * - `parseRef` checks the reference before the board is read. A bad reference is a usage error (exit 2).
 * - `parseHead` checks the head form. A bad head on the command line is a usage error (exit 2).
 *   In the link reader, a bad stored head is a failure (exit 1).
 * - `check` reads the proof and gives a `CheckedRecord`, or a failure (exit 1) for every fault and every mismatch.
 */
export interface RecordCheck {
  readonly point: string;
  readonly summary: string;
  readonly refHelp: string;
  readonly parseRef: (text: string) => CliResult<string>;
  readonly parseHead: (text: string) => CliResult<string>;
  readonly check: (deps: Deps, input: RecordCheckInput) => Promise<CliResult<CheckedRecord>>;
}

export interface WorkFacts {
  /** The reason that the item can not record the head, or null. */
  readonly headConflict: string | null;
  readonly project: RecipeProject;
}

/** The local reads and writes of a work flow. */
export interface WorkHost {
  /** Select a project from the open config. Without an id, require exactly one project. */
  readonly project: (id: string | undefined) => CliResult<RecipeProject>;
  readonly find: (query: Pick<WorkItemQuery, 'point' | typeof flags.ref | 'branch' | 'recordedHead'>) => Promise<CliResult<WorkItemLookup>>;
  readonly facts: (target: Omit<RequestLink, 'point'> & { readonly project?: string }) => Promise<CliResult<WorkFacts>>;
  readonly record: (target: { readonly item: string; readonly ref: string; readonly head?: string; readonly project?: string }) => Promise<CliResult<RecordedWork>>;
  readonly writeEvent: (event: EventFileInput) => Promise<CliResult<EventWrite>>;
}

/**
 * What the core gives to the `commands` hook of a recipe. A recipe imports no loader and no command file, so the core carries what
 * a command of the recipe needs from them. In each call, `command` is the command name that the remedy of a failure tells the
 * person to run again.
 * - `registry` is the registry that the command table is built from.
 * - `locateNode` gives the folder of the node: the folder of the home flag, else the one that the current folder is in.
 * - `loadProject` reads the config of the node in `home` and gives one project. The id names it. Without an id, the node must list
 *   exactly one project. Any other case is a usage error (exit 2) that lists the projects.
 * - `openWork` finds the node and loads its config. Record access also checks the tracker and the closed state.
 */
export interface RecipeHost {
  readonly registry: RecipeRegistry;
  readonly locateNode: (deps: Deps, home: string | undefined, command: CommandName) => Promise<CliResult<string>>;
  readonly loadProject: (
    deps: Deps,
    home: string,
    projectId: string | undefined,
    command: CommandName,
  ) => Promise<CliResult<RecipeProject>>;
  readonly openWork: (deps: Deps, home: string | undefined, command: CommandName, access?: 'read' | 'record') => Promise<CliResult<WorkHost>>;
}

/**
 * What the core needs from a recipe. The core reads no other file of a recipe: it gets the entry from the registry.
 * - `schema` parses the `recipe` block of the shared file.
 * - `approvalPoints` lists the steps that need an approval.
 * - `words` lists the words that only this recipe uses. No core text holds one.
 * - `glossary` holds the plain description of each word of the recipe.
 * - `projectKeys` names the keys that the recipe adds to a project, in the order of the file.
 * - `projectDefaults` gives the value of each of those keys for a new project.
 * - `initProjectKeys` names the keys of the core that `init` writes into a new project. A project of the recipe holds no other.
 * - `roles` sets the role of each layer.
 * - `board` sets the queue key and the stages of the board.
 * - `recordCheck` is the check that `item record` runs. A recipe with none makes that command a usage error.
 * - `commands` gives the rows that the recipe adds to the command table, from the host object. A row whose name a core row or an
 *   earlier row already has is dropped, so a recipe can not replace a command.
 */
export interface RecipeEntry {
  readonly id: string;
  readonly schema: z.ZodType<RecipeConfig>;
  readonly approvalPoints: readonly ApprovalPoint[];
  readonly words: readonly string[];
  readonly glossary: readonly GlossaryEntry[];
  readonly projectKeys: readonly string[];
  readonly projectDefaults: Readonly<Record<string, string>>;
  readonly initProjectKeys: readonly InitProjectKey[];
  readonly roles: RecipeRoles;
  readonly board: RecipeBoard;
  readonly recordCheck?: RecordCheck | undefined;
  readonly commands?: ((host: RecipeHost) => readonly Command[]) | undefined;
}

/** The key of the queue in `board.json`: the key of the recipe, or the default of the core when the recipe gives none. */
export const queueKeyOf = (recipe: RecipeEntry): string => recipe.board.queueKey ?? boardKeys.defaultQueue;

/** The recipes of a package, in the order of their ids. The first one is the default. */
export type RecipeRegistry = readonly [RecipeEntry, ...RecipeEntry[]];

export const recipeIds = (registry: RecipeRegistry): readonly string[] => registry.map((entry) => entry.id);

export const findRecipe = (registry: RecipeRegistry, id: string): RecipeEntry | undefined =>
  registry.find((entry) => entry.id === id);

const [OWNER_MODE] = values.approvalModes;

/** The modes of a list of points where every point waits for the owner. This is the default. */
export const ownerModes = (points: readonly ApprovalPoint[]): ApprovalModes =>
  Object.fromEntries(points.map((point) => [point.id, OWNER_MODE]));
