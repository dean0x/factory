import { readSharedConfig } from '../config/load.js';
import { CONFIG_SCHEMA_VERSION } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { leadsToUserClaudeFolder } from '../core/paths.js';
import { childReasons, commands, commandText, files, keys, maxFileBytes, places, program } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf } from '../state/layout.js';
import { checkFileAddress } from './address.js';
import { deliverToHome, type DeliverInput, type DeliverResult } from './deliver.js';
import { readChildReport, type ChildReportRead } from './report-read.js';

/** What a ping learns about a node. */
export type PingResult =
  | { readonly kind: 'known'; readonly id: string; readonly layer: number; readonly schema: number }
  | {
      readonly kind: 'unknown';
      readonly reason: string;
      /** The schema of the config, when the ping could read it and it is not the current one. */
      readonly schema?: number;
    };

/**
 * How to reach another node. The address says where it is. `ping` learns who answers there, `deliver` puts a message file in its
 * inbox, and `report` reads its report file. A node that cannot be read is `unknown`, never an error, and a delivery that fails is
 * a kind of `DeliverResult`, never a throw. `maxBytes` is the most that one `report` call reads.
 */
export interface Transport {
  ping(address: string): Promise<PingResult>;
  deliver(address: string, input: DeliverInput): Promise<DeliverResult>;
  report(address: string, maxBytes: number): Promise<ChildReportRead>;
}

const unknown = (reason: string, schema?: number): PingResult =>
  schema === undefined ? { kind: 'unknown', reason } : { kind: 'unknown', reason, schema };

const NO_CONFIG = `no ${files.config} found there`;
const CONFIG_UNREADABLE = `${files.config} could not be read`;
const CONFIG_TOO_LARGE = `${files.config} is larger than ${maxFileBytes} bytes`;

/**
 * Read the identity of a node from its shared file. The local file is not read, and no file in the user settings folder of Claude
 * Code. No answer holds a value of the file or the text of a fault of the file system.
 */
export const pingFileHome = async (deps: Deps, home: string, registry: RecipeRegistry): Promise<PingResult> => {
  const { configFile } = layoutOf(home);
  if (await leadsToUserClaudeFolder(deps, configFile)) return unknown(CONFIG_UNREADABLE);
  const info = await deps.fs.statInfo(configFile);
  if (info.ok && info.value?.kind === 'file' && info.value.size > maxFileBytes) return unknown(CONFIG_TOO_LARGE);

  const { state, text } = await readSharedConfig(deps, home, registry);
  switch (state.kind) {
    case 'valid':
      return { kind: 'known', id: state.value.core.node.id, layer: state.value.core.node.layer, schema: state.version };
    case 'missing':
      return unknown(NO_CONFIG);
    case 'unparsable':
      return unknown(text === null ? CONFIG_UNREADABLE : `${files.config} does not parse: ${state.message}`);
    case 'invalid':
      return unknown(childReasons.configInvalid);
    case 'unsafe':
      return unknown(state.message);
    case 'older':
      return unknown(
        `${files.config} has ${keys.root.schema} ${state.version}: run "${commandText(commands.upgrade)}" in that ${places.folder}`,
        state.version,
      );
    case 'newer':
      return unknown(
        `${files.config} has ${keys.root.schema} ${state.version}, but this ${program} reads up to ${CONFIG_SCHEMA_VERSION}: upgrade ${program}`,
        state.version,
      );
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

/** The transport for a file address on this machine. */
export const fileTransport = (deps: Deps, registry: RecipeRegistry): Transport => {
  const ping = async (address: string): Promise<PingResult> => {
    const checked = checkFileAddress(address);
    return checked.ok ? pingFileHome(deps, checked.value, registry) : unknown(checked.error);
  };
  return {
    ping,
    deliver: (address, input) => deliverToHome(deps, ping, address, input),
    report: (address, maxBytes) => readChildReport(deps, address, maxBytes),
  };
};
