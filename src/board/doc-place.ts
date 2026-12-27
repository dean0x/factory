import { join } from 'node:path';
import { visibleLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { program } from '../names.js';
import { docEntryOf } from './doc-entry.js';
import { docFolderOf, factoryDocExists } from './doc-folders.js';

type Folders = Readonly<Record<string, string>>;

/** Where one folder link of a request leads on this machine. Show it as text only, never in JSON, on the board or in a hash. */
interface DocPlace {
  readonly text: string;
  /** The real file name, or the reason why there is none. */
  readonly place: string;
  readonly found: boolean;
}

/** A factory path, a web link and an old factory file name with a colon have no place line, so they give null. */
const docPlaceOf = async (deps: Deps, factory: string, folders: Folders, text: string): Promise<DocPlace | null> => {
  const entry = docEntryOf(text);
  if (entry.kind !== 'folder') return null;
  const { name } = entry;
  const none = (reason: string): DocPlace => ({ text, place: reason, found: false });
  const declared = Object.hasOwn(folders, name) ? folders[name] : undefined;
  const legacy = await factoryDocExists(deps, factory, text);
  if (!legacy.ok) return none(legacy.error.message);
  if (declared === undefined) return legacy.value ? null : none(`folder ${name} is not set here`);
  if (legacy.value) return none(`not clear: it names a ${program} file and a doc folder`);
  const folder = await docFolderOf(deps, name, declared);
  if (!folder.ok) return none(folder.error.message);
  if (folder.value.kind === 'missing') return none(`folder ${name} is missing`);
  return { text, place: visibleLine(join(folder.value.real, entry.path)), found: true };
};

/**
 * The places of the folder links in `docs`, in their order. A folder that is not set or is missing gives a reason and no
 * error, because the text of the request does not depend on it. The check opens no doc.
 */
export const docPlacesOf = async (deps: Deps, factory: string, folders: Folders, docs: readonly string[]): Promise<readonly DocPlace[]> => {
  const places: DocPlace[] = [];
  for (const text of docs) {
    const place = await docPlaceOf(deps, factory, folders, text);
    if (place !== null) places.push(place);
  }
  return places;
};
