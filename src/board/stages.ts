import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import { ok } from '../core/result.js';
import { allOn, isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { commandLines, commandText, flags, flagText, guardIds, maxEchoChars, roles } from '../names.js';
import type { RecipeBoard } from '../recipes/entry.js';
import { storedTimeOf } from './stored-time.js';

/**
 * The stages of an item. The recipe gives the list, the first stage of a new item and the stages that only a flow sets. The core
 * holds no stage word and no flow name: it reads them from the recipe data. A stage is display data and never proof.
 */

/** The mark after a stored stage that the list of the recipe does not hold. */
export const UNLISTED_MARK = '*';

/** The stages of the recipe, in order. A recipe with no stage list gives none. */
export const stagesOf = (board: RecipeBoard): readonly string[] => board.stages ?? [];

/** The stage of a new item: the first of the list, or null when the recipe has no stage list. */
export const firstStageOf = (board: RecipeBoard): string | null => stagesOf(board)[0] ?? null;

/** The flow that sets a listed stage, if the recipe names one. */
export const stageFlowOf = (board: RecipeBoard, stage: string): string | undefined =>
  stagesOf(board).includes(stage) && board.flowOnly !== undefined && Object.hasOwn(board.flowOnly, stage)
    ? board.flowOnly[stage] : undefined;

/** A listed stage, else a usage error (exit 2) that lists the stages. A recipe with no stage list is a usage error too. */
export const requireStage = (board: RecipeBoard, stage: string): CliResult<string> => {
  const stages = stagesOf(board);
  if (stages.length === 0) return usageError('this setup has no stage list');
  if (!stages.includes(stage)) {
    return usageError(`unknown stage ${JSON.stringify(displayLine(stage, maxEchoChars))}; the stages are: ${stages.join(', ')}`);
  }
  return ok(stage);
};

/**
 * A stage that a command may set: a listed stage that no flow reserves. A stage that only a flow sets is a usage error (exit 2) that
 * names the flow, as the recipe gives it. While the guard of board edits is off in `guards`, a command may set such a stage too; the
 * stage must still be listed. The check needs no lock, so a command runs it before it takes the lock.
 */
export const requireSettableStage = (board: RecipeBoard, stage: string, guards: GuardValues = allOn): CliResult<string> => {
  const listed = requireStage(board, stage);
  if (!listed.ok) return listed;
  const flow = stageFlowOf(board, stage);
  return flow === undefined || !isGuardOn(guards, guardIds.boardEdits) ? listed : usageError(`the stage ${stage} is set only by the ${flow}`);
};

const stageMoveCommand = (stage: string): string =>
  `${commandText(commandLines.itemMove)} <id> ${flagText(flags.stage)} ${stage}`;

const gateRemedy = (back: string): string =>
  `Move it back to ${back}, or wait for the ${roles.owner}'s move. To move it back, run "${stageMoveCommand(back)}".`;

/** Refuse an operation that must not act on an item at the owner gate. */
export const checkGateHeld = (board: RecipeBoard, stage: string | null): CliResult<void> => {
  const gate = board.ownerGate;
  return gate !== undefined && stage === gate.stage
    ? safetyRefusal(`the item is held at ${gate.stage}`, gateRemedy(gate.back))
    : ok(undefined);
};

/** Check a listed stage move against the owner gate. The caller reads the item and its stage time under the lock. */
export const checkGateMove = (
  board: RecipeBoard,
  from: string | null,
  to: string,
  since: string | undefined,
  storedSince: unknown,
): CliResult<void> => {
  const gate = board.ownerGate;
  const relay = gate !== undefined && from === gate.stage && to === gate.next;
  if (since !== undefined && !relay) {
    return usageError(
      `a stage time pin applies only to the ${roles.owner} gate move`,
      `Remove the stage time pin. Run "${stageMoveCommand('<stage>')}" with a permitted stage.`,
    );
  }
  if (gate === undefined || from === to) return ok(undefined);
  if (relay) {
    const remedy = gateRemedy(gate.back);
    if (since === undefined) return safetyRefusal(`the move to ${gate.next} needs the stage time pin`, remedy);
    const stamp = storedTimeOf(storedSince);
    if (stamp === null) return safetyRefusal('the item has no stored stage time in the required UTC format', remedy);
    if (since !== stamp) return safetyRefusal('the pin does not match the stored stage time', remedy);
    return ok(undefined);
  }
  if (to !== gate.back) {
    const held = checkGateHeld(board, from);
    if (!held.ok) return held;
  }
  const enter = `First move it to ${gate.stage} with "${stageMoveCommand(gate.stage)}". Then wait for the ${roles.owner}'s move.`;
  if (to === gate.next) return safetyRefusal(`an item can move to ${gate.next} only from ${gate.stage}`, enter);
  const stages = stagesOf(board);
  if (from === gate.back && stages.indexOf(to) > stages.indexOf(gate.stage)) {
    return safetyRefusal(`a move from ${gate.back} can not skip ${gate.stage}`, enter);
  }
  return ok(undefined);
};

/**
 * A stored stage for a line of output: cleaned for display, as written, and with `UNLISTED_MARK` after it when the list of the
 * recipe does not hold it. The list is the recipe's, and a stored value is data, so an unlisted stage is shown and never refused.
 */
export const stageShown = (board: RecipeBoard, stored: string): string =>
  `${displayLine(stored)}${stagesOf(board).includes(stored) ? '' : UNLISTED_MARK}`;
