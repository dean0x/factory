import { checkClose, headConflictOf } from '../board/edit.js';
import { readDecisionLog, readWaiting } from '../board/files.js';
import { requireLocalKind } from '../board/local.js';
import { checkInputOf, findWorkItem, recordWork, workerOf } from '../board/record-flow.js';
import type { RequestLinkRules } from '../board/requests.js';
import { shown } from '../board/text.js';
import { localBoardOf, openNodeConfig, requestLinkRulesOf, type OpenBoard } from '../commands/board-open.js';
import { syncUsageAfterChange } from '../commands/usage-trigger.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import type { Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { guardValuesFor } from '../guards/effective.js';
import { ok } from '../core/result.js';
import { commandText, files, flags, flagText, roles, type CommandName } from '../names.js';
import type { RecipeHost, RecipeProject, RecipeRegistry, WorkHost } from '../recipes/index.js';
import { writeEventFile } from '../report/event-file.js';
import { layoutOf } from '../state/layout.js';
import { resolveUsageTarget } from '../workers/usage-target.js';
import { failure, usageError, type CliResult } from './errors.js';

const listedIds = (projects: readonly RecipeProject[]): string => projects.map((project) => project.id).join(', ');

/** The project that the id names. Without an id, the only project of the node. Each remedy names the command to run again. */
const projectOf = (projects: readonly RecipeProject[], projectId: string | undefined, command: CommandName): CliResult<RecipeProject> => {
  const again = commandText(command);
  if (projectId !== undefined) {
    const named = projects.find((candidate) => candidate.id === projectId);
    return named === undefined
      ? usageError(
          `the project ${JSON.stringify(projectId)} is not listed in the config of this ${roles.node}`,
          projects.length === 0
            ? `The config lists no project. Add a project to ${files.config}, then run "${again}" again.`
            : `The listed projects are: ${listedIds(projects)}. Run "${again}" again with a listed project.`,
        )
      : ok(named);
  }
  const [only, ...others] = projects;
  if (only === undefined) {
    return usageError(`the config of this ${roles.node} lists no project`, `Add a project to ${files.config}, then run "${again}" again.`);
  }
  return others.length === 0
    ? ok(only)
    : usageError(
        `this ${roles.node} lists more than one project, so the command needs ${flagText(flags.project)}`,
        `The listed projects are: ${listedIds(projects)}. Run "${again}" again with ${flagText(flags.project)} PROJECT.`,
      );
};

const findOf = (deps: Deps, { home, config, connector }: OpenBoard, rules: RequestLinkRules, command: CommandName): WorkHost['find'] =>
  async (query) => {
    const items = await connector.listItems({ all: true });
    if (!items.ok) return items;
    const layout = layoutOf(home);
    const waiting = await readWaiting(deps, layout);
    if (!waiting.ok) return waiting;
    const log = await readDecisionLog(deps, layout);
    if (!log.ok) return log;
    return findWorkItem(items.value, waiting.value, log.value, rules, {
      ...query, closed: config.core.board?.closed, workerField: config.core.board?.worker_field, remedy: { command, rest: '' },
    });
  };

const factsOf = (deps: Deps, board: OpenBoard): WorkHost['facts'] =>
  async (target) => {
    const items = await board.connector.listItems({ all: true });
    if (!items.ok) return items;
    const item = items.value.find((candidate) => candidate.id === target.item);
    if (item === undefined) return failure(`${files.board} has no item ${shown(target.item)}`, `Check the item in ${files.board}.`);
    const worker = workerOf(item, board.config.core.board?.worker_field);
    if (!worker.ok) return worker;
    const input = await checkInputOf(deps, board, { id: item.id, ref: target.ref, project: target.project }, target.ref, worker.value);
    if (!input.ok) return input;
    return ok({ headConflict: headConflictOf(item, target.head), project: input.value.project });
  };

const workHostOf = (deps: Deps, board: OpenBoard, rules: RequestLinkRules, command: CommandName): WorkHost => ({
  project: (id) => projectOf(board.config.recipe.projects, id, command),
  find: findOf(deps, board, rules, command),
  facts: factsOf(deps, board),
  record: ({ item, ref, head, project }) => recordWork(deps, board, { id: item, ref, head, project }),
  writeEvent: (event) => writeEventFile(deps, board.home, event),
});

/** Give the recipe the node, config and board operations it needs without imports from the command layer. */
export const recipeHostFor = (registry: RecipeRegistry): RecipeHost => {
  const locateNode: RecipeHost['locateNode'] = async (deps, home, command) => {
    const located = await locateHomeFolder(deps, home, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry), command);
    return located.ok ? ok(located.value.home) : located;
  };
  return {
    registry,
    locateNode,
    loadProject: async (deps, home, projectId, command) => {
      const config = await loadConfig(deps, home, registry);
      return config.ok ? projectOf(config.value.recipe.projects, projectId, command) : config;
    },
    openWork: async (deps, homeFlag, command, access = 'read') => {
      const opened = await openNodeConfig(deps, homeFlag, registry, command);
      if (!opened.ok) return opened;
      const { home, config } = opened.value;
      const rules = requestLinkRulesOf(config);
      if (rules === undefined) return usageError(`the ${roles.recipe} ${config.entry.id} has no work check`);
      if (access === 'record') {
        const local = requireLocalKind(config.core.tracker.kind, command, await guardValuesFor(deps));
        if (!local.ok) return local;
        const closed = checkClose({ recipe: config.entry.board, config: config.core.board });
        if (!closed.ok) return closed;
      }
      const target = access === 'record' ? resolveUsageTarget() : undefined;
      const afterTaskCommit = target?.ok ? () => syncUsageAfterChange(deps, home, config, target.value) : undefined;
      const board = { home, config, connector: localBoardOf(deps, home, config, command, afterTaskCommit) };
      return ok(workHostOf(deps, board, rules, command));
    },
  };
};
