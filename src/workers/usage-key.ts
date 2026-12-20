import { z } from 'zod';
import type { Deps } from '../core/deps.js';
import { err, ok, type Result } from '../core/result.js';
import { files, program, usageNames } from '../names.js';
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

/** Read the local tag without a write. A tag that cannot be read or used counts as absent. */
export const readHomeTag = async (deps: Deps, home: string): Promise<HomeTag | null> => {
  const layout = layoutOf(home);
  const found = await readCheckedFile(deps, [
    { path: layout.stateDir, what: 'the state folder' },
    { path: layout.runtimeDir, what: 'the run-time folder' },
  ], { path: homeTagFileOf(layout), what: `the ${files.homeTag} file` }, tagLength + 1);
  if (!found.ok || found.value.state !== 'text') return null;
  const { text } = found.value;
  const tag = parseHomeTag(text.endsWith('\n') ? text.slice(0, -1) : text);
  return tag.ok ? tag.value : null;
};
