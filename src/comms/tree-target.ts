import { resolve } from 'node:path';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import type { CoreConfig, LinkConfig } from '../config/schema.js';
import { accessFaultOf } from '../core/access.js';
import type { Deps } from '../core/deps.js';
import { inFactorySession } from '../core/factory-session.js';
import { comparable, isInUserClaudeFolder, isSameOrInside } from '../core/paths.js';
import { err, ok, type Err, type Result } from '../core/result.js';
import { actionTreeKeys, actionTreeWords, keys, treeReasons } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { checkFileAddress } from './address.js';
import { configAccessOf } from './config-access.js';

type TreeRefusal = { readonly reason: (typeof treeReasons)[keyof typeof treeReasons]; readonly exitCode: 4 };
type ChildCore = Pick<CoreConfig, typeof keys.root.node | typeof keys.root.owner | typeof keys.root.parent>;
type Owner = CoreConfig[typeof keys.root.owner];
interface TreeLister {
  /** The checked real home of the node that lists this child. */
  readonly home: string;
  readonly layer: number;
  readonly listedId: string;
}

const refused = (reason: TreeRefusal[typeof actionTreeKeys.node.reason]): Err<TreeRefusal> => err({ reason, exitCode: 4 });

const requireTargetPath = async (
  deps: Deps, path: string, kind: 'dir' | 'file', optional = false,
): Promise<Result<void, TreeRefusal>> => {
  const found = await deps.fs.lstatInfo(path);
  if (!found.ok) return refused(treeReasons.targetUnreadable);
  if (found.value === null) return optional ? ok(undefined) : refused(treeReasons.targetUnreadable);
  if (found.value.kind === 'link') return refused(treeReasons.targetLink);
  if (found.value.kind !== kind) return refused(treeReasons.targetWrongKind);
  const fault = accessFaultOf(deps, found.value);
  if (fault === 'otherOwner') return refused(treeReasons.targetOtherOwner);
  if (fault === 'writableByOthers') return refused(treeReasons.targetWritable);
  if (kind === 'file' && (await configAccessOf(deps, path)) !== 'safe') return refused(treeReasons.targetUnreadable);
  return ok(undefined);
};

/** Check a child's paths without a text read. Registration and config agreement are separate checks. */
export const trustTreeTarget = async (deps: Deps, entry: LinkConfig, rootReal: string): Promise<Result<string, TreeRefusal>> => {
  const address = checkFileAddress(entry.address);
  if (!address.ok) return refused(treeReasons.addressInvalid);

  // Remove a trailing slash or dot before lstat so it checks the folder itself.
  const path = resolve(address.value);
  if (isInUserClaudeFolder(deps, path)) return refused(treeReasons.registrationRefused);
  const folder = await requireTargetPath(deps, path, 'dir');
  if (!folder.ok) return folder;
  const real = await deps.fs.realpath(path);
  if (!real.ok) return refused(treeReasons.realpathFailed);
  if (isInUserClaudeFolder(deps, real.value)) return refused(treeReasons.registrationRefused);
  const childKey = comparable(deps, real.value);
  const rootKey = comparable(deps, rootReal);
  if (isSameOrInside(rootKey, childKey) || isSameOrInside(childKey, rootKey)) return refused(treeReasons.rootOverlap);

  const layout = layoutOf(real.value);
  const shared = await requireTargetPath(deps, layout.configFile, 'file');
  if (!shared.ok) return shared;
  // The first schema can have no local file. If a local file exists, it must pass the same checks.
  const local = await requireTargetPath(deps, layout.localConfigFile, 'file', true);
  if (!local.ok) return local;
  const state = await requireTargetPath(deps, layout.stateDir, 'dir');
  return state.ok ? ok(real.value) : state;
};

export const agreeWithOwner = (child: Owner, root: Owner): Result<void, TreeRefusal> =>
  child.display === root.display && child.github === root.github && child.prefix === root.prefix
    ? ok(undefined)
    : refused(treeReasons.otherOwner);

/** Check the identity of a child from its parsed config before it can give the walk more targets. */
export const agreeWithLister = async (
  deps: Deps,
  child: ChildCore,
  lister: TreeLister,
  root: Pick<CoreConfig, typeof keys.root.owner>,
): Promise<Result<void, TreeRefusal>> => {
  if (child.node.id !== lister.listedId) return refused(treeReasons.otherId);
  if (child.node.layer !== lister.layer - 1) return refused(treeReasons.otherLayer);
  const owner = agreeWithOwner(child.owner, root.owner);
  if (!owner.ok || child.parent === null) return owner;
  const address = checkFileAddress(child.parent.address);
  if (!address.ok) return refused(treeReasons.otherParent);
  const real = await deps.fs.realpath(address.value);
  return real.ok && comparable(deps, real.value) === comparable(deps, lister.home)
    ? ok(undefined)
    : refused(treeReasons.otherParent);
};

/** Stop a tree upgrade before home lookup when the process has a session marker. */
export const requireTreeOutsideSession = (deps: Pick<Deps, 'env'>): CliResult<void> =>
  inFactorySession(deps)
    ? safetyRefusal(treeReasons.sessionRefusal, actionTreeWords.outsideSession)
    : ok(undefined);
