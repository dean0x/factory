import { join, resolve } from 'node:path';
import type { Deps, PathKind } from '../core/deps.js';
import { leadsToUserClaudeFolder } from '../core/paths.js';
import { err, ok, type Result } from '../core/result.js';
import { createInFolder } from '../core/safe-write.js';
import { address as addressNames, messageFile, messageHeaderLines, nodeInbox, privateFile } from '../names.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { checkFileAddress } from './address.js';
import type { PingResult } from './transport.js';

/** What the sender gives to `deliver`. The sender sets `targetLayer` to its own layer minus 1. */
export interface DeliverInput {
  readonly senderId: string;
  readonly senderAddress: string;
  readonly targetId: string;
  readonly targetLayer: number;
  readonly body: string;
}

/**
 * What a delivery did. A result holds kinds and paths that this process made, and never text that came from the child.
 * `mismatch` holds the path of the file that stays when the removal failed, else null.
 */
export type DeliverResult =
  | { readonly kind: 'written'; readonly path: string }
  | { readonly kind: 'notAnswering' }
  | { readonly kind: 'mismatch'; readonly stranded: string | null }
  | { readonly kind: 'full' }
  | { readonly kind: 'io' };

type Refusal = Exclude<DeliverResult, { readonly kind: 'written' }>;
type Step<T> = Result<T, Refusal>;
type Ping = (address: string) => Promise<PingResult>;

const NOT_ANSWERING: Refusal = { kind: 'notAnswering' };
const FULL: Refusal = { kind: 'full' };
const IO: Refusal = { kind: 'io' };

/** The kind of a path of the child, or null when nothing is there. A link is followed. The text of a fault is dropped. */
const kindOf = async (deps: Deps, path: string): Promise<Step<PathKind | null>> => {
  const seen = await deps.fs.stat(path);
  return seen.ok ? ok(seen.value) : err(IO);
};

/** The real path of the home, found once: a folder with a config file, not in the user settings folder of Claude Code. */
const locateHome = async (deps: Deps, path: string): Promise<Step<string>> => {
  if (await leadsToUserClaudeFolder(deps, path)) return err(NOT_ANSWERING);
  const home = await kindOf(deps, path);
  if (!home.ok) return home;
  if (home.value !== 'dir') return err(NOT_ANSWERING);
  const real = await deps.fs.realpath(path);
  if (!real.ok) return err(IO);
  const config = await kindOf(deps, layoutOf(real.value).configFile);
  if (!config.ok) return config;
  return config.value === 'file' ? ok(real.value) : err(NOT_ANSWERING);
};

/** The bytes of one name in the inbox. Only a regular file adds bytes. */
const bytesOf = async (deps: Deps, path: string): Promise<Step<number>> => {
  const seen = await deps.fs.lstat(path);
  if (!seen.ok) return err(IO);
  if (seen.value !== 'file') return ok(0);
  const info = await deps.fs.statInfo(path);
  return info.ok ? ok(info.value?.size ?? 0) : err(IO);
};

/**
 * Check the count and the bytes of the inbox. The read stops at the cap of files, so the cost is bounded by the cap. With the new
 * file, the inbox must hold at most `maxFiles` files and `maxBytes` bytes. No inbox yet holds nothing.
 */
const requireRoom = async (deps: Deps, layout: Layout, incomingBytes: number): Promise<Step<void>> => {
  const inbox = await kindOf(deps, layout.inboxDir);
  if (!inbox.ok) return inbox;
  let bytes = incomingBytes;
  if (inbox.value !== null) {
    const names = await deps.fs.listLimited(layout.inboxDir, nodeInbox.maxFiles);
    if (!names.ok) return err(IO);
    if (names.value.length >= nodeInbox.maxFiles) return err(FULL);
    for (const name of names.value) {
      const used = await bytesOf(deps, join(layout.inboxDir, name));
      if (!used.ok) return used;
      bytes += used.value;
    }
  }
  return bytes > nodeInbox.maxBytes ? err(FULL) : ok(undefined);
};

/** The name of a new message file: the time, the id of the sender and random hex. */
const nameOf = (deps: Deps, senderId: string): Step<string> => {
  const random = deps.randomHex(messageFile.randomBytes);
  if (!random.ok) return err(IO);
  const stamp = deps.now().toISOString().replace(/[:.]/g, '-');
  return ok(`${[stamp, senderId, random.value].join(messageFile.separator)}${messageFile.suffix}`);
};

/** Create the file. The inbox is made without its parent, so a state folder that is not there is never made: the fault is `io`. */
const writeMessage = async (deps: Deps, layout: Layout, name: string, text: string): Promise<Step<string>> => {
  const target = { parent: layout.stateDir, folder: layout.inboxDir, name, mode: privateFile.fileMode, folderMode: privateFile.folderMode };
  const created = await createInFolder(deps, target, text);
  return created.ok ? ok(created.value) : err(IO);
};

/** Remove the file that this call made. The call removes a file or a link only, so a folder in its place stays. True when nothing of the file is left. */
const removeMade = async (deps: Deps, path: string): Promise<boolean> => (await deps.fs.removeFile(path)).ok;

const answersAsTarget = (answer: PingResult, input: DeliverInput): boolean =>
  answer.kind === 'known' && answer.id === input.targetId && answer.layer === input.targetLayer;

/**
 * Deliver a message file to the `.factory/inbox/` folder of the node at a `file://` address. `ping` is the ping of the
 * transport. The steps, in this order:
 *  1. The real path of the home, found once: a folder with a config file (else `notAnswering`). Both pings and the write use that
 *     real path.
 *  2. The first ping: no answer is `notAnswering`, and another id or layer than the target is `mismatch`. Nothing is written yet.
 *  3. The count and the bytes of the inbox. The count reads at most `nodeInbox.maxFiles` names (`full`).
 *  4. A new file with a name made here, mode 600, never replacing a file. The inbox is made with mode 700 if it is not there. The
 *     state folder is never made. `createInFolder` writes through no link at the state folder or at the inbox.
 *  5. The second ping. Unless it answers with the same id and layer, the file is removed and the value is `mismatch`; if the
 *     removal fails, `mismatch` holds the path of the file.
 * Every other fault is `io`. No result holds text of the child.
 */
export const deliverToHome = async (deps: Deps, ping: Ping, address: string, input: DeliverInput): Promise<DeliverResult> => {
  const checked = checkFileAddress(address);
  if (!checked.ok) return NOT_ANSWERING;
  const home = await locateHome(deps, resolve(checked.value));
  if (!home.ok) return home.error;
  const target = `${addressNames.scheme}${home.value}`;
  const first = await ping(target);
  if (first.kind !== 'known') return NOT_ANSWERING;
  if (!answersAsTarget(first, input)) return { kind: 'mismatch', stranded: null };

  const layout = layoutOf(home.value);
  const text = [...messageHeaderLines(input), '', input.body].join('\n');
  const room = await requireRoom(deps, layout, Buffer.byteLength(text, 'utf8'));
  if (!room.ok) return room.error;
  const name = nameOf(deps, input.senderId);
  if (!name.ok) return name.error;
  const written = await writeMessage(deps, layout, name.value, text);
  if (!written.ok) return written.error;

  if (answersAsTarget(await ping(target), input)) return { kind: 'written', path: written.value };
  return { kind: 'mismatch', stranded: (await removeMade(deps, written.value)) ? null : written.value };
};
