import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { userFileLock } from '../core/private-file.js';
import { err, ok, type Result } from '../core/result.js';
import { withFolderLock } from '../core/safe-write.js';
import { commandLines, commandText, files, privateFile, program, usageNames } from '../names.js';
import { homeTagFileOf, layoutOf } from '../state/layout.js';
import { readCheckedFile } from './registry.js';

const tagLength = 8;
const homeTagSchema = z.string().length(tagLength).regex(/^[0-9a-f]+$/).brand<'HomeTag'>();
export type HomeTag = z.output<typeof homeTagSchema>;

export const parseHomeTag = (value: unknown): Result<HomeTag, 'invalid_home_tag'> => {
  const parsed = homeTagSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err('invalid_home_tag');
};

/** The same rule checks outgoing names and names in meter answers. */
export const meterLabelSchema = z.string().refine((value) => usageNames.meterLabel.exec(value)?.[0] === value);

const labelOf = (value: string): Result<string, 'invalid_meter_label'> => {
  const parsed = meterLabelSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err('invalid_meter_label');
};

export const sourceOf = (homeTag: HomeTag): Result<string, 'invalid_meter_label'> => labelOf(`${program}-${homeTag}`);
export const keyOf = (homeTag: HomeTag, itemId: string): Result<string, 'invalid_meter_label'> =>
  labelOf(`${program}:${homeTag}:${itemId}`);

const invalidTag = () => failure(
  'The local meter tag is invalid.',
  `Check the ${files.homeTag} file. Then run "${commandText(commandLines.usageRefresh)}".`,
);

const storedHomeTag = async (deps: Deps, layout: ReturnType<typeof layoutOf>): Promise<CliResult<HomeTag | null>> => {
  const found = await readCheckedFile(deps, [
    { path: layout.stateDir, what: 'the state folder' },
    { path: layout.runtimeDir, what: 'the run-time folder' },
  ], { path: homeTagFileOf(layout), what: `the ${files.homeTag} file` }, tagLength + 1);
  if (!found.ok) return found;
  if (found.value.state === 'absent') return ok(null);
  if (found.value.state === 'invalid') return invalidTag();
  const { text } = found.value;
  const tag = parseHomeTag(text.endsWith('\n') ? text.slice(0, -1) : text);
  return tag.ok ? tag : invalidTag();
};

/** Read the local tag without a write. A tag that cannot be read or used counts as absent. */
export const readHomeTag = async (deps: Deps, home: string): Promise<HomeTag | null> => {
  const found = await storedHomeTag(deps, layoutOf(home));
  return found.ok ? found.value : null;
};

/** Create the tag only if it is still absent under the file lock. */
export const writeHomeTag = async (deps: Deps, home: string): Promise<CliResult<HomeTag>> => {
  const layout = layoutOf(home);
  const found = await storedHomeTag(deps, layout);
  if (!found.ok) return found;
  if (found.value !== null) return ok(found.value);
  const target = {
    parent: layout.stateDir, folder: layout.runtimeDir, name: files.homeTag,
    mode: privateFile.fileMode, folderMode: privateFile.folderMode,
  };
  return withFolderLock(deps, target, userFileLock, async () => {
    const current = await storedHomeTag(deps, layout);
    if (!current.ok) return current;
    if (current.value !== null) return ok(current.value);
    const random = deps.randomHex(tagLength / 2);
    if (!random.ok) return random;
    const tag = parseHomeTag(random.value);
    if (!tag.ok) return failure('Cannot make a local meter tag.');
    const saved = await deps.fs.writeTextAtomic(homeTagFileOf(layout), `${tag.value}\n`, layout.runtimeDir, privateFile.fileMode);
    return saved.ok ? tag : saved;
  });
};
