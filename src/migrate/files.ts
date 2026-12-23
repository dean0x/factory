import { join } from 'node:path';
import { blockNames, dirs, files, schema1 } from '../names.js';
import { stateRel } from '../state/layout.js';

/** A file or a folder that moves. Both paths are relative to the state folder. */
export interface FileMove {
  readonly from: string;
  readonly to: string;
}

/**
 * A file with managed blocks that moves outside the state folder. Both paths are relative to the root. The file moves
 * only when it holds a managed block, because a file of the owner at that place is not a file of this tool.
 */
export interface RootMove {
  readonly from: string;
  readonly to: string;
}

/** The moves outside the state folder. `CLAUDE.md` leaves the root, which holds no instruction file. */
export const rootMoves: readonly RootMove[] = [{ from: files.claudeMd, to: join(dirs.coordinator, files.claudeMd) }];

/** A managed block that gets a new name. */
export interface BlockRename {
  readonly from: string;
  readonly to: string;
}

/** What changes in the files of the state folder when the state goes from version `from` to `to`. */
export interface FileStep {
  readonly from: number;
  readonly to: number;
  readonly moves: readonly FileMove[];
  readonly renames: readonly BlockRename[];
}

/** The renames of the managed blocks from state schema 1. The state migration uses the same list. */
export const schema1BlockRenames: readonly BlockRename[] = [{ from: schema1.protocolBlock, to: blockNames.worker }];

export const fileSteps: readonly FileStep[] = [
  {
    from: 1,
    to: 2,
    moves: [
      { from: schema1.protocolFile, to: stateRel.worker },
      { from: schema1.briefsDir, to: dirs.orders },
    ],
    renames: schema1BlockRenames,
  },
];

/**
 * The old names of the managed blocks that any step renamed. A file can hold a block under its old name after a step,
 * for example a block that a person edited, which the step kept. So the names count at every state version.
 */
export const blockRenamesOf = (steps: readonly FileStep[]): readonly BlockRename[] => steps.flatMap((step) => step.renames);

/** The steps that take the state from version `from` to version `to`, in order. */
export const stepsBetween = (steps: readonly FileStep[], from: number, to: number): readonly FileStep[] =>
  steps.filter((step) => step.from >= from && step.to <= to).sort((left, right) => left.from - right.from);
