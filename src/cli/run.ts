import { withGuards, type Deps } from '../core/deps.js';
import { guardSourceFor } from '../core/guard-source.js';
import { allGuardsOn, guardedHomeOf } from '../guards/effective.js';
import type { GuardSource } from '../guards/types.js';
import { hasFactoryHome, hookOutputOf, runHook } from '../hooks/hook.js';
import { runStatusline } from '../hooks/statusline.js';
import { commands, commandText, env, flags, flagShorts, flagText, helpTopics, hookNames, program, schemaIds, stateCommands, type CommandName } from '../names.js';
import { exitCodeFor, exitCodeOf, failure } from './errors.js';
import { foundHomeOption } from './home-option.js';
import { detectStyle, printable, renderError, renderJson, renderText, renderWarnings } from './output.js';
import { recipes, type RecipeRegistry } from '../recipes/index.js';
import { commandTableFor, globalOptions, parseFlags, renderCommandHelp, renderHelp, type Command, type Given } from './table.js';
import { wordsOutput } from './words.js';

export interface Sink {
  stdout(text: string): Promise<void>;
  stderr(text: string): Promise<void>;
  readonly isTTY: boolean;
}

const HELP_WORDS: readonly string[] = [commands.help, flagText(flags.help), `-${flagShorts.help}`];
const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
/** The value of `process.platform` on native Windows, where the tmux and shell steps cannot work. */
const NATIVE_WINDOWS = 'win32';

/** True when the command line is the route of the hook of Claude Code: a hook event or the status line. */
export const isHookRoute = (argv: readonly string[]): boolean => argv[0] === commands.hook;

/**
 * The hook of Claude Code. It never fails the session that runs it, so every path exits 0: the route comes before the
 * check of the platform and before the flags. A refusal or a failure of any kind, a throw included, becomes one line on
 * stderr. The `SessionStart` of a worker prints one JSON object with its role text, or the refusal text when a check of the
 * text fails or the input cannot be used, in one write to stdout, and each problem of the hook is one line on stderr. The checks are: links, owner and
 * mode, size, encoding, plain text, block markers and the acceptance of the owner. Every other event, and every
 * session of the coordinator, prints nothing to stdout. The word `statusline` prints the status line.
 */
const runHookRoute = async (words: readonly string[], deps: Deps, sink: Sink, registry: RecipeRegistry): Promise<number> => {
  const note = (reason: string): string => `${program} ${commands.hook}: ${printable(reason).replace(/\s+/g, ' ')}\n`;
  try {
    if (words.length === 1 && words[0] === hookNames.statusline) {
      const shown = await runStatusline(deps, registry);
      await sink.stdout(shown.text);
      if (shown.note !== null) await sink.stderr(note(shown.note));
      return EXIT_OK;
    }
    const result = await runHook(deps, words, registry);
    if (!result.ok) {
      await sink.stderr(note(result.error.message));
    } else {
      if (result.value.context !== null) await sink.stdout(JSON.stringify(hookOutputOf(result.value.context)));
      for (const problem of result.value.problems) await sink.stderr(note(problem));
    }
  } catch (cause) {
    await sink.stderr(note(`internal error: ${cause instanceof Error ? cause.message : 'unknown'}`));
  }
  return EXIT_OK;
};

/**
 * The guard source of a command row. A row with the home flag finds its node home, so its pre-read uses that flag in the order of
 * the command. `init` reads the node of its home flag in the same order: a new folder is no node yet, so every guard is on there.
 * Git runs `state guard` in the state folder, so its node home is the folder above it, and a folder with another name keeps every guard
 * on. Every other row has every guard on. The name only fills a remedy line that the pre-read never shows.
 */
const guardSourceOfRow = (deps: Deps, command: Command, given: Given, registry: RecipeRegistry): GuardSource => {
  if (command.name === commands.state && given.positionals()[0] === stateCommands.guard) {
    const home = guardedHomeOf(deps.cwd);
    return home === null ? allGuardsOn : guardSourceFor(deps, home, registry, commands.state);
  }
  if (command.options[flags.home] !== foundHomeOption && command.name !== commands.init) return allGuardsOn;
  const name: CommandName = Object.values(commands).find((known) => known === command.name) ?? commands.help;
  return guardSourceFor(deps, given.string(flags.home), registry, name);
};

/** Run one command line. The registry sets the recipes that the commands accept. The package registry is the default. */
export const runCli = async (
  argv: readonly string[],
  deps: Deps,
  sink: Sink,
  registry: RecipeRegistry = recipes,
): Promise<number> => {
  const table = commandTableFor(registry);
  const findCommand = (name: string) => table.find((command) => command.name === name);
  const [first, ...rest] = argv;
  if (isHookRoute(argv)) {
    // The hook acts on the node that FACTORY_HOME names, so its pre-read uses that home. With no such home it reads nothing.
    const guards = hasFactoryHome(deps) ? guardSourceFor(deps, deps.env[env.home], registry, commands.hook) : allGuardsOn;
    return runHookRoute(rest, withGuards(deps, guards), sink, registry);
  }
  if (deps.platform.os === NATIVE_WINDOWS) {
    // The remedy names the command that the person typed, when the table holds it. The name comes from the table, not from the line.
    const typed = (first === undefined ? undefined : findCommand(first)?.name) ?? commands.help;
    const unsupported = failure(`${program} runs on macOS and Linux`, `Use WSL, then run "${commandText(typed)}" there.`);
    await sink.stderr(renderError(unsupported.error));
    return exitCodeOf[unsupported.error.kind];
  }

  if (first === commands.help && rest[0] === helpTopics.words) {
    const parsed = parseFlags(rest.slice(1), globalOptions);
    if (!parsed.ok) {
      await sink.stderr(
        renderError({ ...parsed.error, hint: `Run "${commandText(commands.help)} ${helpTopics.words}".` }),
      );
      return exitCodeOf[parsed.error.kind];
    }
    const output = await wordsOutput(deps, registry);
    if (parsed.value.bool(flags.json)) {
      await sink.stdout(renderJson(output.json));
    } else {
      const style = detectStyle(deps.env, sink.isTTY, parsed.value.bool(flags.noColor));
      await sink.stdout(renderText(output, style, parsed.value.bool(flags.quiet)));
    }
    return EXIT_OK;
  }

  if (first === undefined || HELP_WORDS.includes(first)) {
    const topic = first === commands.help ? findCommand(rest[0] ?? '') : undefined;
    await sink.stdout(topic === undefined ? renderHelp(table) : renderCommandHelp(topic));
    return EXIT_OK;
  }

  const command = findCommand(first === flagText(flags.version) ? commands.version : first);
  if (command === undefined) {
    const unknown = renderError({ kind: 'usage', message: `unknown command "${first}"` });
    await sink.stderr(`${unknown}\n${renderHelp(table)}`);
    return EXIT_USAGE;
  }

  const parsed = parseFlags(rest, { ...globalOptions, ...command.options }, command.positionals === true, command.terminator);
  if (!parsed.ok) {
    const message = command.usageMessage?.(parsed.error.message) ?? parsed.error.message;
    await sink.stderr(
      renderError({ ...parsed.error, message, hint: `Run "${commandText(command.name)} ${flagText(flags.help)}".` }),
    );
    return exitCodeOf[parsed.error.kind];
  }
  const given = parsed.value;

  if (given.bool(flags.help)) {
    await sink.stdout(renderCommandHelp(command));
    return EXIT_OK;
  }

  const json = given.bool(flags.json);
  const result = await command.run(given, withGuards(deps, guardSourceOfRow(deps, command, given, registry)));

  if (!result.ok) {
    // A command with the double dash rule keeps stdout for its child, so a usage error with the JSON flag writes no document there.
    if (json && command.terminator === undefined) {
      await sink.stdout(renderJson({ schema: schemaIds.error, error: result.error }));
    }
    await sink.stderr(renderError(result.error, !json && !given.bool(flags.tree)));
    return exitCodeFor(result.error);
  }

  if (json) {
    await sink.stdout(renderJson(result.value.json));
  } else {
    const style = detectStyle(deps.env, sink.isTTY, given.bool(flags.noColor));
    await sink.stdout(renderText(result.value, style, given.bool(flags.quiet)));
    await sink.stderr(renderWarnings(result.value.warnings));
  }
  return result.value.failed ? (result.value.exitCode ?? EXIT_FAILURE) : EXIT_OK;
};
