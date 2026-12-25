import { join } from 'node:path';
import { visibleLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { requireNoLinks } from '../core/root-paths.js';
import { allOn } from '../guards/effective.js';
import { commandLines, program } from '../names.js';
import { folderNameOf } from './doc-entry.js';
import { docFolderLinkRemedy, docFolderOf, factoryDocExists } from './doc-folders.js';
import { docEntryOf } from './edit.js';

type Folders = Readonly<Record<string, string>>;

/** Where one folder link of a request leads on this machine. Show it as text only, never in JSON, on the board or in a hash. */
export interface DocPlace {
  readonly text: string;
  /** The real file name, or the reason why there is none. */
  readonly place: string;
  readonly found: boolean;
}

/** A factory path, a web link and an old factory file name with a colon have no place line, so they give null. */
const docPlaceOf = async (deps: Deps, factory: string, folders: Folders, text: string): Promise<DocPlace | null> => {
  const name = folderNameOf(text);
  if (name === undefined) return null;
  const none = (reason: string): DocPlace => ({ text, place: reason, found: false });
  const declared = Object.hasOwn(folders, name) ? folders[name] : undefined;
  const legacy = await factoryDocExists(deps, factory, text);
  if (!legacy.ok) return none(legacy.error.message);
  if (declared === undefined) return legacy.value ? null : none(`folder ${name} is not set here`);
  if (legacy.value) return none(`not clear: it names a ${program} file and a doc folder`);
  const entry = docEntryOf(text, allOn, commandLines.requestDoc);
  if (!entry.ok || entry.value.kind !== 'folder') return none('refused: the path fails the doc folder rule');
  const folder = await docFolderOf(deps, factory, name, declared);
  if (!folder.ok) return none(`refused: ${folder.error.message}`);
  if (folder.value.kind === 'missing') return none(`folder ${name} is missing`);
  const { real } = folder.value;
  const file = join(real, entry.value.path);
  const linked = await requireNoLinks(deps, real, [file], docFolderLinkRemedy(commandLines.requestDoc));
  return linked.ok ? { text, place: visibleLine(file), found: true } : none('refused: the path below the folder has a link or can not be checked');
};

/**
 * The places of the folder links in `docs`, in their order. A folder that is not set, is missing or is refused gives a reason and no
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
