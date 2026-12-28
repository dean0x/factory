import { parseArgs } from 'node:util';
import type { Deps } from '../core/deps.js';
import { hookOutputOf, runHook } from '../hooks/hook.js';
import { runStatusline } from '../hooks/statusline.js';
import { commands, commandText, flags, flagShorts, flagText, helpTopics, hookNames, oldStateHook, program, removedCommandHint, schemaIds } from '../names.js';
import { exitCodeFor, exitCodeOf, failure } from './errors.js';
import { detectStyle, printable, renderError, renderJson, renderText, renderWarnings } from './output.js';
import { recipes, type RecipeRegistry } from '../recipes/index.js';
import { commandTableFor, globalOptions, parseFlags, renderCommandHelp, renderHelp } from './table.js';
import { wordsOutput } from './words.js';

export interface Sink {
  stdout(text: string): Promise<void>;
  readonly confirmedStdout?: Deps['writeStdout'];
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
 * stderr. The `SessionStart` of a worker prints one JSON object with its role text in one write to stdout, and each problem of the
 * hook is one line on stderr. Every other event, and every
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

/** Only for an error: old options can prevent a strict parse. Never dispatch a command from these words. */
const removedUsage = (name: string, args: readonly string[]) => {
  const { positionals, values } = parseArgs({
    args: [...args], strict: false, allowPositionals: true,
    options: { [flags.home]: { type: 'string' }, [flags.json]: { type: 'boolean' } },
  });
  const hint = removedCommandHint(name, positionals[0] ?? '');
  return { hint, words: hint === undefined ? args : positionals, json: hint !== undefined && values[flags.json] === true };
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
  if (isHookRoute(argv)) return runHookRoute(rest, deps, sink, registry);
  if (oldStateHook.words.every((word, index) => argv[index] === word)) return EXIT_OK;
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
    const { hint, json } = removedUsage(first, rest);
    const error = { kind: 'usage' as const, message: `unknown command "${first}"`, ...(hint === undefined ? {} : { hint }) };
    if (json) await sink.stdout(renderJson({ schema: schemaIds.error, error }));
    await sink.stderr(`${renderError(error)}\n${renderHelp(table)}`);
    return EXIT_USAGE;
  }

  const parsed = parseFlags(rest, { ...globalOptions, ...command.options }, command.positionals === true, command.terminator);
  if (!parsed.ok) {
    if (command.invalidFlags !== undefined) {
      const stop = rest.indexOf('--');
      const optionWords = stop === -1 ? rest : rest.slice(0, stop);
      const output = command.invalidFlags(rest);
      await sink.stdout(optionWords.includes(flagText(flags.json))
        ? renderJson(output.json)
        : renderText(output, detectStyle(deps.env, sink.isTTY, false), false));
      return EXIT_USAGE;
    }
    const { words, json } = removedUsage(first, rest);
    const message = command.usageMessage?.(parsed.error.message, words) ?? parsed.error.message;
    const error = { ...parsed.error, message, hint: `Run "${commandText(command.name)} ${flagText(flags.help)}".` };
    if (json) await sink.stdout(renderJson({ schema: schemaIds.error, error }));
    await sink.stderr(renderError(error));
    return exitCodeOf[parsed.error.kind];
  }
  const given = parsed.value;

  if (given.bool(flags.help)) {
    await sink.stdout(renderCommandHelp(command));
    return EXIT_OK;
  }

  const json = given.bool(flags.json);
  const result = await command.run(given, deps);

  if (!result.ok) {
    // A command with the double dash rule keeps stdout for its child, so a usage error with the JSON flag writes no document there.
    if (json && command.terminator === undefined) {
      await sink.stdout(renderJson({ schema: schemaIds.error, error: result.error }));
    }
    await sink.stderr(renderError(result.error, !json && !given.bool(flags.tree)));
    return exitCodeFor(result.error);
  }

  const output = result.value;
  const text = json ? renderJson(output.json) : renderText(output, detectStyle(deps.env, sink.isTTY, given.bool(flags.noColor)), given.bool(flags.quiet));
  if (output.afterOutput !== undefined && sink.confirmedStdout !== undefined) {
    const written = await sink.confirmedStdout(text);
    if (!written.ok) {
      await sink.stderr(renderError(written.error));
      return exitCodeFor(written.error);
    }
  } else {
    await sink.stdout(text);
  }
  if (output.afterOutput !== undefined) {
    const saved = await output.afterOutput();
    if (!saved.ok) {
      await sink.stderr(renderError(saved.error, !json));
      return exitCodeFor(saved.error);
    }
  }
  if (!json) await sink.stderr(renderWarnings(output.warnings));
  return output.failed ? (output.exitCode ?? EXIT_FAILURE) : EXIT_OK;
};
