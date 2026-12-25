import { failure, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok, type Err } from '../core/result.js';
import { blockNames, roleText, setupFileOf } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { readSetupText, renderableSetupText, setupFaultText, type SetupFault } from '../state/setup-text.js';
import { workerFileTemplatesFor } from '../templates/index.js';
import type { BlockTemplate } from '../templates/types.js';

/**
 * The role text of a worker session: the package worker rules and the setup text of the worker, behind one fixed source line. This
 * module is the one reader of that text. The hook, the launch, the reset and the doctor check all call it, so they find the same
 * faults. It reads the setup file and never the rendered worker file, which is a copy for people.
 */

/** Why a role text can not hold the setup text, or why there is no role text (`configNotUsable`). */
export type RoleFault =
  | { readonly kind: SetupFault | 'configNotUsable' }
  /** The whole text is above the cap. `size` is in characters, and `free` is the count of characters that the setup text may hold. */
  | { readonly kind: 'overCap'; readonly size: number; readonly free: number };

/**
 * What a read of the role text finds: the text, or a fault. With a fault, `fallback` is the text for a session that starts all the
 * same: the package rules and one line that names the fault. It is null when the config gives no worker rules.
 */
export type RoleRead =
  | { readonly kind: 'ok'; readonly text: string; readonly chars: number }
  | { readonly kind: 'fault'; readonly fault: RoleFault; readonly fallback: string | null };

/**
 * Join the source line, worker rules, context rules and any worker setup text, in that order.
 * The order of the templates does not change the result.
 */
export const composeRoleText = (templates: readonly BlockTemplate[]): string => {
  const bodyOf = (name: string): string | undefined => templates.find((template) => template.name === name)?.body;
  const bodies = [bodyOf(blockNames.worker), bodyOf(blockNames.workerContext), bodyOf(blockNames.setupWorker)]
    .filter((body): body is string => body !== undefined);
  return [roleText.sourceLine, ...bodies].join(roleText.joiner);
};

/** The characters of setup text that the cap leaves after the package part and the joiner. */
const freeRoomOf = (packageText: string): number =>
  Math.max(0, roleText.maxChars - packageText.length - roleText.joiner.length);

/**
 * The warning for a role text above the cap, or null when the text fits or the templates hold no worker block. A command
 * that renders the worker file gives this warning and still writes its files. The text names its size, the cap and the
 * characters that the setup text may hold. `retry` is the command that a person runs again after the fix.
 */
export const roleTextSizeWarning = (templates: readonly BlockTemplate[], retry: string): string | null => {
  if (!templates.some((template) => template.name === blockNames.worker)) return null;
  const size = composeRoleText(templates).length;
  if (size <= roleText.maxChars) return null;
  const free = freeRoomOf(composeRoleText(templates.filter((template) => template.name !== blockNames.setupWorker)));
  return `${roleText.tooLargeText(size)}. ${roleText.remedies.shorten(free, retry)}`;
};

/** The words of a fault, with the name of the setup file and with no text of the file. */
export const roleFaultReason = (fault: RoleFault): string => {
  switch (fault.kind) {
    case 'configNotUsable':
      return roleText.configNotUsable;
    case 'overCap':
      return roleText.tooLargeText(fault.size);
    default:
      return setupFaultText(setupFileOf(blockNames.setupWorker), fault.kind);
  }
};

/**
 * Read the role text of a node: the package worker rules, rendered for the config, and the text of `setup/roles/worker.md` when that
 * file is there. A fault of the setup file (`readSetupText`) or a whole text above the cap gives the fault and the fallback. A text is
 * never cut.
 */
export const readRoleText = async (
  deps: Deps,
  { home, config }: { readonly home: string; readonly config: FactoryConfig },
): Promise<RoleRead> => {
  const packageTemplates = workerFileTemplatesFor(config, null);
  if (!packageTemplates.some((template) => template.name === blockNames.worker)) {
    return { kind: 'fault', fault: { kind: 'configNotUsable' }, fallback: null };
  }
  const packageText = composeRoleText(packageTemplates);
  const faultOf = (fault: RoleFault): RoleRead =>
    ({ kind: 'fault', fault, fallback: [packageText, roleText.setupFault(roleFaultReason(fault))].join(roleText.joiner) });

  const setup = await readSetupText(deps, layoutOf(home).setupWorkerFile);
  if (!setup.ok) return faultOf({ kind: setup.error });
  const text = composeRoleText(workerFileTemplatesFor(config, renderableSetupText(setup.value)));
  return text.length > roleText.maxChars
    ? faultOf({ kind: 'overCap', size: text.length, free: freeRoomOf(packageText) })
    : { kind: 'ok', text, chars: text.length };
};

const remedyOf = (fault: RoleFault, retry: string): string => {
  switch (fault.kind) {
    case 'overCap':
      return roleText.remedies.shorten(fault.free, retry);
    case 'configNotUsable':
      return roleText.remedies.config(retry);
    default:
      return roleText.remedies.correct(retry);
  }
};

/**
 * The error of a launch, a reset or a check for a fault of the role text (exit 1). The message names the fault. The remedy line names
 * one fix and `retry`, the command that stopped, as a person types it.
 */
export const roleFaultError = (fault: RoleFault, retry: string): Err<CliError> => failure(roleFaultReason(fault), remedyOf(fault, retry));

/**
 * The check before a launch and before a new worker: a fault of the role text is the error of `roleFaultError`. The call reads the
 * text and drops it, so it changes nothing.
 */
export const requireRoleText = async (
  deps: Deps,
  { home, config, retry }: { readonly home: string; readonly config: FactoryConfig; readonly retry: string },
): Promise<CliResult<void>> => {
  const read = await readRoleText(deps, { home, config });
  return read.kind === 'ok' ? ok(undefined) : roleFaultError(read.fault, retry);
};
