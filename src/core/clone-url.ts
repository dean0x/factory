import { address } from '../names.js';

const HOST = '[A-Za-z0-9][A-Za-z0-9.-]*';
export const plainHostPattern = new RegExp(`^${HOST}$`);
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
/** A scheme and the user part after it. A value such as `helper::https://user@host` holds the scheme in the middle. */
const SCHEME_AND_USER = /([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)@/g;
/** A colon before the first slash: git reads the value as `host:path`, or as the address of a transport helper. */
const HOST_AND_PATH = /^[^/:]+:/;
/** The user part of the form `user:password@host:path`. */
const SCP_PASSWORD = /^([^/@:]+):[^/]*@(?=[^/]*:)/;
const GIT_SUFFIX = '.git';

/** A repo on a host: a URL with any scheme but `file`, or the scp form. The host can share it. */
export interface RemoteUrl {
  readonly kind: 'remote';
  readonly url: string;
  /** The last part of the path without the git suffix. */
  readonly name: string;
}

/** A file URL. It names a folder of this machine. */
export interface FileUrl {
  readonly kind: 'file';
  readonly url: string;
  readonly path: string;
  readonly name: string;
}

/** A value that is no URL: a path of this machine. */
export interface LocalPath {
  readonly kind: 'local';
}

export type CloneTarget = RemoteUrl | FileUrl | LocalPath;

const nameOf = (path: string): string => {
  const last = path.split('/').filter((part) => part !== '').at(-1) ?? '';
  return last.endsWith(GIT_SUFFIX) ? last.slice(0, -GIT_SUFFIX.length) : last;
};

/** Read a value as git reads it: a URL with a scheme, the scp form `host:path`, or else a path of this machine. */
export const parseCloneUrl = (text: string): CloneTarget => {
  const scheme = SCHEME.exec(text);
  if (scheme !== null) {
    const rest = text.slice(scheme[0].length);
    const slash = rest.indexOf('/');
    const path = slash < 0 ? '' : rest.slice(slash);
    return `${(scheme[1] ?? '').toLowerCase()}://` === address.scheme
      ? { kind: 'file', url: text, path, name: nameOf(path) }
      : { kind: 'remote', url: text, name: nameOf(path) };
  }
  const host = HOST_AND_PATH.exec(text);
  return host === null ? { kind: 'local' } : { kind: 'remote', url: text, name: nameOf(text.slice(host[0].length)) };
};

/**
 * The URL as the shared file holds it: with no user part. An ssh URL and the form `user@host:path` keep the user name, because ssh
 * needs it, and lose the password.
 */
export const withoutUserPart = (url: string): string =>
  url
    .replace(SCHEME_AND_USER, (_whole, scheme: string, userPart: string) => {
      const user = scheme.toLowerCase().includes('ssh') ? (userPart.split(':', 1)[0] ?? '') : '';
      return `${scheme}://${user === '' ? '' : `${user}@`}`;
    })
    .replace(SCP_PASSWORD, '$1@');

/** What a repo origin is, for the `url` key of a project. */
export type OriginClass =
  /** A URL of a host, with no user part. */
  | { readonly kind: 'shareable'; readonly url: string; readonly name: string }
  /** A file URL: a local source. */
  | { readonly kind: 'file'; readonly url: string; readonly name: string }
  /** No origin, or a local path. The repo can not be shared. */
  | { readonly kind: 'other' };

/** Sort the origin of a repo. The user part of an origin never reaches the result. */
export const classifyOrigin = (origin: string | null): OriginClass => {
  const target = parseCloneUrl(origin ?? '');
  if (target.kind === 'local') return { kind: 'other' };
  return target.kind === 'file'
    ? { kind: 'file', url: target.url, name: target.name }
    : { kind: 'shareable', url: withoutUserPart(target.url), name: target.name };
};
