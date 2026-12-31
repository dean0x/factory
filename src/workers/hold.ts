import { failure, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { roles, workerHold, workerRecord } from '../names.js';
import { workerPathsOf } from '../state/layout.js';
import { readWorkerFile } from './registry.js';

/**
 * The hold word of a worker (design 4.11): `parked` or `on-hold` in the file `hold-word` of the folder of the worker, or `none` with no
 * file. Only `worker mark` writes the file. The rows of `worker list --json` and `status --json` read it.
 * A recovery sends no line to a worker with a hold word (`planRecovery`), and no other check reads the word.
 */

export type HoldWord = (typeof workerHold.words)[keyof typeof workerHold.words];
/** The hold of a worker: a hold word, or `none`. */
export type Hold = HoldWord | typeof workerHold.none;

/** The words that `worker mark` takes, in this order: each hold word, then `none`. */
export const markWords: readonly Hold[] = [...Object.values(workerHold.words), workerHold.none];

/** The hold of a word that a person typed, or null for a word that is not one of `markWords`. */
export const holdOf = (word: string): Hold | null => markWords.find((hold) => hold === word) ?? null;

/** What a read of the hold file of a worker finds: the hold (`none` with no file), or the reason that the file can not be used. */
export type HoldRead = { readonly kind: 'hold'; readonly hold: Hold } | { readonly kind: 'fault'; readonly reason: string };

const HOLD_WHAT = 'the hold file';

/** The hold word of a file text: exactly one hold word and one new line. Any other text gives null. */
const wordOfText = (text: string): HoldWord | null => {
  if (!text.endsWith('\n')) return null;
  const hold = holdOf(text.slice(0, -1));
  return hold === null || hold === workerHold.none ? null : hold;
};

/**
 * Read the hold of a worker. The read checks the workers folder, the folder of the worker and the file (`readWorkerFile`): it
 * caps the bytes. No file is `none`. A file that is not valid, or a fault of the file system, gives the reason,
 * and the reason never holds a part of the file. It never fails.
 */
export const readHold = async (deps: Deps, home: string, id: string): Promise<HoldRead> => {
  const found = await readWorkerFile(deps, home, id, { of: 'holdFile', what: HOLD_WHAT, maxBytes: workerHold.maxBytes });
  if (!found.ok) return { kind: 'fault', reason: found.error.message };
  if (found.value.state === 'absent') return { kind: 'hold', hold: workerHold.none };
  if (found.value.state === 'invalid') return { kind: 'fault', reason: found.value.reason };
  const word = wordOfText(found.value.text);
  return word === null ? { kind: 'fault', reason: `${HOLD_WHAT} holds no hold word` } : { kind: 'hold', hold: word };
};

/**
 * Set the hold of a worker. A hold word replaces the file with one write: a reader sees the old word or the new word, never a part.
 * The write makes no folder, so a worker that a dismiss removed is a failure. `none` removes the file. The caller checks that the worker has a record. An id that is not a slug is a
 * failure, and no path is touched.
 */
export const writeHold = async (deps: Deps, home: string, id: string, hold: Hold): Promise<CliResult<void>> => {
  if (!isSlug(id)) return failure(`cannot mark the ${roles.worker}: the id is not a slug`);
  const { holdFile } = workerPathsOf(home, id);
  return hold === workerHold.none
    ? deps.fs.removeFile(holdFile)
    : deps.fs.writeTextAtomic(holdFile, `${hold}\n`, workerRecord.fileMode);
};
