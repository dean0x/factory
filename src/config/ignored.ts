import { isRecord } from '../migrate/inspect.js';
import { files, ignoredKeys, keys } from '../names.js';

/** The place of a key in a config file, from the root of the file. */
type KeyPath = readonly [string, ...string[]];

/** The keys that have no effect. A config file of an earlier version can still hold them, with any value. */
const IGNORED_PATHS: readonly KeyPath[] = [
  [ignoredKeys.guards],
  [ignoredKeys.sharedGuards],
  [ignoredKeys.approval],
  [keys.root.owner, ignoredKeys.ownerPrefix],
];

/** One ignored key of a config file, with the value that the file holds. A command that writes the whole file keeps it. */
export interface IgnoredValue {
  readonly path: KeyPath;
  readonly value: unknown;
}

/** The ignored keys of the two config files. */
export interface IgnoredValues {
  readonly shared: readonly IgnoredValue[];
  readonly local: readonly IgnoredValue[];
}

const ignoredAt = (raw: unknown, path: KeyPath): readonly IgnoredValue[] => {
  let value = raw;
  for (const key of path) {
    if (!isRecord(value) || !Object.hasOwn(value, key)) return [];
    value = value[key];
  }
  return [{ path, value }];
};

const withoutPath = (raw: unknown, [key, ...rest]: readonly string[]): unknown => {
  if (key === undefined || !isRecord(raw) || !Object.hasOwn(raw, key)) return raw;
  const { [key]: value, ...others } = raw;
  return rest.length === 0 ? others : { ...raw, [key]: withoutPath(value, rest) };
};

/** Take the ignored keys out of a raw config file, so that the strict schema never sees them. */
export const splitIgnored = (raw: unknown): { readonly raw: unknown; readonly ignored: readonly IgnoredValue[] } => ({
  raw: IGNORED_PATHS.reduce(withoutPath, raw),
  ignored: IGNORED_PATHS.flatMap((path) => ignoredAt(raw, path)),
});

/** The one line about the ignored keys that the two files hold, or null when they hold none. */
export const ignoredKeysLine = ({ shared, local }: IgnoredValues): string | null => {
  const named = (values: readonly IgnoredValue[], file: string): readonly string[] => values.map(({ path }) => `${path.join('.')} in ${file}`);
  const found = [...named(local, files.localConfig), ...named(shared, files.config)];
  if (found.length === 0) return null;
  return found.length === 1
    ? `The key ${found.join('')} has no effect now. You can delete it.`
    : `The keys ${found.slice(0, -1).join(', ')} and ${found.at(-1)} have no effect now. You can delete them.`;
};
