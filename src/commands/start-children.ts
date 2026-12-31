import { probeChildren } from '../comms/children.js';
import { checkFileAddress } from '../comms/address.js';
import { fileTransport } from '../comms/transport.js';
import type { LinkConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { shellWord } from '../core/shell-word.js';
import { sessionExists } from '../launch/tmux-run.js';
import { commands, commandText, flags, flagText, reportWords } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';

/** The longest time for the whole check: it reads the config file of each child and asks tmux for its session. */
const CHECK_MS = 5_000;

const linesOf = async (deps: Deps, children: readonly LinkConfig[], registry: RecipeRegistry): Promise<readonly string[]> => {
  const lines: string[] = [];
  for (const row of await probeChildren(fileTransport(deps, registry), children)) {
    if (row.status !== reportWords.childStates.ok || (await sessionExists(deps, row.id))) continue;
    const path = checkFileAddress(row.address);
    if (!path.ok) continue;
    const start = `${commandText(commands.start)} ${flagText(flags.home)} ${shellWord(path.value)}`;
    lines.push(`The child ${row.id} does not run. Start it with "${start}".`);
  }
  return lines;
};

/**
 * One line for each child that answers and whose session does not run, with the command that starts it. A child that does not
 * answer is not named, and a check that does not end in time names none. So the check never changes the result of the command.
 * With no children, nothing is read.
 */
export const stoppedChildLines = async (
  deps: Deps, children: readonly LinkConfig[], registry: RecipeRegistry,
): Promise<readonly string[]> => {
  if (children.length === 0) return [];
  const controller = new AbortController();
  const late = deps.sleep(CHECK_MS, controller.signal).then((): readonly string[] => []);
  try {
    return await Promise.race([linesOf(deps, children, registry), late]);
  } finally {
    controller.abort();
  }
};
