import { join } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { preparePrivateFolder, userStatePathOf } from '../core/private-file.js';
import { ok } from '../core/result.js';
import { privateFile } from '../names.js';
import { checkFreeText } from './typing.js';

const nameBytes = 16;
const nameAttempts = 4;

export const filePointer = (path: string): string => `Read ${path} and do what it says.`;

/** Save the text as it came in. A name that already exists is left alone. */
export const saveTaskFile = async (deps: Deps, text: string, inbox: string | null): Promise<CliResult<string>> => {
  for (let attempt = 0; attempt < nameAttempts; attempt += 1) {
    const random = deps.randomHex(nameBytes);
    if (!random.ok) return random;
    const name = `task-${random.value}.txt`;
    const path = inbox === null ? userStatePathOf(deps, join('tasks', name)) : join(inbox, name);
    if (path === null) return failure('cannot find the user state folder');
    if (!checkFreeText(filePointer(path)).ok) return failure('the task file path cannot be typed on one plain line');
    if (attempt === 0) {
      const ready = await preparePrivateFolder(deps, path);
      if (!ready.ok) return ready;
    }
    const saved = await deps.fs.writeTextExclusive(path, text, privateFile.fileMode);
    if (!saved.ok) return saved;
    if (saved.value) return ok(path);
  }
  return failure('cannot find a new task file name');
};
