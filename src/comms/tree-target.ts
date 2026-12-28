import { resolve } from 'node:path';
import { exitCodeOf } from '../cli/errors.js';
import type { LinkConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { err, ok, type Err, type Result } from '../core/result.js';
import { actionTreeKeys, treeReasons } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { checkFileAddress } from './address.js';

type TreeRefusal = { readonly reason: (typeof treeReasons)[keyof typeof treeReasons]; readonly exitCode: number };

const refused = (reason: TreeRefusal[typeof actionTreeKeys.node.reason]): Err<TreeRefusal> => err({ reason, exitCode: exitCodeOf.failure });

/** The path must exist and have the kind. A link is followed. */
const requireTargetPath = async (
  deps: Deps, path: string, kind: 'dir' | 'file', optional = false,
): Promise<Result<void, TreeRefusal>> => {
  const found = await deps.fs.stat(path);
  if (!found.ok) return refused(treeReasons.targetUnreadable);
  if (found.value === null) return optional ? ok(undefined) : refused(treeReasons.targetUnreadable);
  return found.value === kind ? ok(undefined) : refused(treeReasons.targetWrongKind);
};

/**
 * Find the real home of a child and check its paths without a text read. Config agreement is a separate check. The folder can be
 * the start folder, above it or inside it: the walk takes each real folder one time.
 */
export const locateTreeTarget = async (deps: Deps, entry: LinkConfig): Promise<Result<string, TreeRefusal>> => {
  const address = checkFileAddress(entry.address);
  if (!address.ok) return refused(treeReasons.addressInvalid);

  const path = resolve(address.value);
  const seen = await deps.fs.stat(path);
  if (!seen.ok || seen.value === null) return refused(treeReasons.targetUnreadable);
  const real = await deps.fs.realpath(path);
  if (!real.ok) return refused(treeReasons.realpathFailed);

  const layout = layoutOf(real.value);
  const folder = await requireTargetPath(deps, real.value, 'dir');
  if (!folder.ok) return folder;
  const shared = await requireTargetPath(deps, layout.configFile, 'file');
  if (!shared.ok) return shared;
  // The first schema can have no local file.
  const local = await requireTargetPath(deps, layout.localConfigFile, 'file', true);
  if (!local.ok) return local;
  const state = await requireTargetPath(deps, layout.stateDir, 'dir');
  return state.ok ? ok(real.value) : state;
};

/** Check that a child has the id that its parent lists, before it can give the walk more targets. The start folder has no lister. */
export const agreeWithLister = (id: string, lister: { readonly listedId: string } | null): Result<void, TreeRefusal> =>
  lister === null || id === lister.listedId ? ok(undefined) : refused(treeReasons.otherId);
