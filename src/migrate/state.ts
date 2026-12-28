import { failure } from '../cli/errors.js';
import { ok } from '../core/result.js';
import { stateKeys } from '../names.js';
import { schema1BlockRenames } from './files.js';
import { isRecord } from './inspect.js';
import type { Migration } from './runner.js';

const FROM = 1;
const TO = 2;

/** The old and present names that share an entry after the rename. */
const blockNameClashes = (blocks: Readonly<Record<string, unknown>>) =>
  schema1BlockRenames.filter(({ from, to }) => Object.hasOwn(blocks, from) && Object.hasOwn(blocks, to));

/** The choices that an upgrade must show when two records for one block differ. */
export const stateRecordChoices = (raw: unknown) => {
  if (!isRecord(raw) || raw[stateKeys.schemaVersion] !== FROM) return [];
  const blocks = raw[stateKeys.blocks];
  return isRecord(blocks) ? blockNameClashes(blocks).filter(({ from, to }) => blocks[from] !== blocks[to]) : [];
};

/** Schema 1 to 2: the version goes up, and the block names that changed in the state folder change in the map. */
const stateSchema1To2: Migration = {
  from: FROM,
  to: TO,
  apply: (raw) => {
    if (!isRecord(raw)) return failure('the state must be a mapping of keys');
    const blocks = raw[stateKeys.blocks];
    if (!isRecord(blocks)) return failure(`${stateKeys.blocks} must be a mapping`);
    const renamed = new Map(schema1BlockRenames.map((rename) => [rename.from, rename.to]));
    const replaced = new Set(blockNameClashes(blocks).map(({ from }) => from));
    const entries = Object.entries(blocks).filter(([name]) => !replaced.has(name));
    return ok({
      ...raw,
      [stateKeys.schemaVersion]: TO,
      [stateKeys.blocks]: Object.fromEntries(entries.map(([name, version]) => [renamed.get(name) ?? name, version])),
    });
  },
};

/** The migrations of the state file. */
export const stateMigrations: readonly Migration[] = [stateSchema1To2];
