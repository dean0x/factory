import type { DecisionAskInput, DecisionLogInput, LocalBoard } from '../board/contract.js';
import { readWaiting, type WaitingDoc } from '../board/files.js';
import { createLocalBoard } from '../board/local.js';
import type { RequestLinkRules } from '../board/requests.js';
import type { CliResult } from '../cli/errors.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { ok } from '../core/result.js';
import { commands, type CommandName } from '../names.js';
import { queueKeyOf, type RecipeRegistry } from '../recipes/index.js';
import { layoutOf } from '../state/layout.js';

export { recordApprovalMode } from '../board/record-flow.js';

interface OpenNodeConfig {
  readonly home: string;
  readonly config: FactoryConfig;
}

/** The board of one node: its folder, its config and its connector. */
export interface OpenBoard extends OpenNodeConfig {
  readonly connector: LocalBoard;
}

/** The recipe rules for reads of stored links. */
export const requestLinkRulesOf = (config: FactoryConfig): RequestLinkRules | undefined => {
  const check = config.entry.recordCheck;
  return check === undefined ? undefined : {
    points: config.entry.approvalPoints.map((point) => point.id),
    parseRef: check.parseRef,
    parseHead: check.parseHead,
  };
};

/**
 * The connector of the board of the node at `home`, for a config that is loaded. `command` is the command that a stop of the
 * connector tells the person to run again. The tracker kind of the config decides whether a write is allowed: only the kind `local`
 * writes.
 */
export const localBoardOf = (
  deps: Deps, home: string, config: FactoryConfig, command: CommandName, afterTaskCommit?: () => Promise<void>,
): LocalBoard => {
  return createLocalBoard(deps, layoutOf(home), {
    queueKey: queueKeyOf(config.entry),
    recipe: config.entry.board,
    config: config.core.board,
    command,
    tracker: config.core.tracker.kind,
    node: config.core.node.id,
    requestLinkRules: requestLinkRulesOf(config),
    docFolders: config.core.doc_folders,
    projects: config.recipe.projects.map((project) => project.id),
    owner: config.core.owner,
    afterTaskCommit,
  });
};

/** Find the node folder and load its config. */
export const openNodeConfig = async (
  deps: Deps,
  homeFlag: string | undefined,
  registry: RecipeRegistry,
  command: CommandName,
): Promise<CliResult<OpenNodeConfig>> => {
  const located = await locateHomeFolder(
    deps,
    homeFlag,
    (readDeps, folder) => readNodeIdentity(readDeps, folder, registry),
    command,
  );
  if (!located.ok) return located;
  const home = located.value.home;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  return ok({ home, config: loaded.value });
};

/** Open the node and build its board connector. */
export const openBoard = async (
  deps: Deps,
  homeFlag: string | undefined,
  registry: RecipeRegistry,
  command: CommandName,
  onTaskCommit?: (deps: Deps, home: string, config: FactoryConfig) => Promise<void>,
): Promise<CliResult<OpenBoard>> => {
  const opened = await openNodeConfig(deps, homeFlag, registry, command);
  if (!opened.ok) return opened;
  const { home, config } = opened.value;
  const afterTaskCommit = onTaskCommit === undefined ? undefined : () => onTaskCommit(deps, home, config);
  return ok({ home, config, connector: localBoardOf(deps, home, config, command, afterTaskCommit) });
};

/**
 * The port that `dismiss --closed` uses to write the decision row of a free, before the free. It is a parameter of the command, so a
 * test gives a log of its own, and the command never builds a connector itself.
 */
export interface DecisionLogPort {
  /** Adds one row to the decision log of the node at `home`, in one state commit. The value is the id of the new row. */
  log(deps: Deps, home: string, config: FactoryConfig, input: DecisionLogInput): Promise<CliResult<string>>;
}

/** The decision log of the local board. */
export const boardDecisionLog: DecisionLogPort = {
  log: (deps, home, config, input) => localBoardOf(deps, home, config, commands.dismiss).logDecision(input),
};

/** The port that dismiss uses to read and open owner requests. */
export interface RequestPort {
  waiting(deps: Deps, home: string): Promise<CliResult<WaitingDoc>>;
  ask(deps: Deps, home: string, config: FactoryConfig, input: DecisionAskInput): Promise<CliResult<string>>;
}

/** The owner requests of the local board. */
export const boardRequests: RequestPort = {
  waiting: (deps, home) => readWaiting(deps, layoutOf(home)),
  ask: (deps, home, config, input) => localBoardOf(deps, home, config, commands.dismiss).askDecision(input),
};
