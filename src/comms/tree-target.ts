import { resolve } from 'node:path';
import type { CoreConfig, LinkConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { comparable, isInUserClaudeFolder, isSameOrInside } from '../core/paths.js';
import { err, ok, type Err, type Result } from '../core/result.js';
import { actionTreeKeys, keys, treeReasons } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { checkFileAddress } from './address.js';

type TreeRefusal = { readonly reason: (typeof treeReasons)[keyof typeof treeReasons]; readonly exitCode: 4 };
interface TreeLister {
  readonly layer: number;
  readonly listedId: string;
}

const refused = (reason: TreeRefusal[typeof actionTreeKeys.node.reason]): Err<TreeRefusal> => err({ reason, exitCode: 4 });

/** The path must exist and have the kind. A link is followed. */
const requireTargetPath = async (
  deps: Deps, path: string, kind: 'dir' | 'file', optional = false,
): Promise<Result<void, TreeRefusal>> => {
  const found = await deps.fs.stat(path);
  if (!found.ok) return refused(treeReasons.targetUnreadable);
  if (found.value === null) return optional ? ok(undefined) : refused(treeReasons.targetUnreadable);
  return found.value === kind ? ok(undefined) : refused(treeReasons.targetWrongKind);
};

/** Find the real home of a child and check its paths without a text read. Registration and config agreement are separate checks. */
export const locateTreeTarget = async (deps: Deps, entry: LinkConfig, rootReal: string): Promise<Result<string, TreeRefusal>> => {
  const address = checkFileAddress(entry.address);
  if (!address.ok) return refused(treeReasons.addressInvalid);

  const path = resolve(address.value);
  if (isInUserClaudeFolder(deps, path)) return refused(treeReasons.registrationRefused);
  const seen = await deps.fs.lstat(path);
  if (!seen.ok || seen.value === null) return refused(treeReasons.targetUnreadable);
  // The real path comes before the first call that follows a link, so no call goes to the user folder of Claude Code.
  const real = await deps.fs.realpath(path);
  if (!real.ok) return refused(treeReasons.realpathFailed);
  if (isInUserClaudeFolder(deps, real.value)) return refused(treeReasons.registrationRefused);
  const childKey = comparable(deps, real.value);
  const rootKey = comparable(deps, rootReal);
  if (isSameOrInside(rootKey, childKey) || isSameOrInside(childKey, rootKey)) return refused(treeReasons.rootOverlap);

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

/** Check the identity of a child from its parsed config before it can give the walk more targets. */
export const agreeWithLister = (child: Pick<CoreConfig, typeof keys.root.node>, lister: TreeLister): Result<void, TreeRefusal> => {
  if (child.node.id !== lister.listedId) return refused(treeReasons.otherId);
  return child.node.layer === lister.layer - 1 ? ok(undefined) : refused(treeReasons.otherLayer);
};
