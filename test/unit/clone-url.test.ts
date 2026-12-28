import { describe, expect, it } from 'vitest';
import { classifyOrigin, parseCloneUrl, repoKeyOf, withoutUserPart } from '../../src/core/clone-url.js';

describe('parseCloneUrl', () => {
  it.each([
    ['https://github.com/acme/web.git', 'web'],
    ['https://github.com/acme/web', 'web'],
    ['https://github.com/acme/web/', 'web'],
    ['https://host:8443/acme/web.git', 'web'],
    ['https://acme@dev.azure.com/acme/project/_git/web', 'web'],
    ['https://user:p4ss@host/acme/web.git', 'web'],
    ['http://git.host.example/acme/web.git', 'web'],
    ['git://host/acme/web.git', 'web'],
    ['ssh://git@github.com/acme/web.git', 'web'],
    ['ssh://git@host:2222/acme/web', 'web'],
    ['git@github.com:acme/web.git', 'web'],
    ['host-alias:acme/web.git', 'web'],
    ['https://github.com/acme/.github.git', '.github'],
    ['https://github.com/acme/_name', '_name'],
    ['https://host', ''],
  ])('reads %s as a remote URL with the repo name "%s"', (text, name) => {
    expect(parseCloneUrl(text)).toEqual({ kind: 'remote', url: text, name });
  });

  it('reads a file URL, with or without the word localhost', () => {
    expect(parseCloneUrl('file:///srv/acme/web.git')).toMatchObject({ kind: 'file', path: '/srv/acme/web.git', name: 'web' });
    expect(parseCloneUrl('file://localhost/srv/acme/web')).toMatchObject({ kind: 'file', path: '/srv/acme/web' });
  });

  it.each(['/w/web', '../web', 'web', '~/web', '/w/odd:name@x', './odd:name', '-x', ''])('reads "%s" as a path of this machine', (text) => {
    expect(parseCloneUrl(text)).toEqual({ kind: 'local' });
  });
});

describe('withoutUserPart', () => {
  it.each([
    ['https://ghp_S3cretT0kenValue@github.com/acme/web.git', 'https://github.com/acme/web.git'],
    ['https://user:p4ss@github.com/acme/web.git', 'https://github.com/acme/web.git'],
    ['https://user:p@ss@github.com/acme/web.git', 'https://github.com/acme/web.git'],
    ['https://user:p ss@github.com/acme/web.git', 'https://github.com/acme/web.git'],
    ['HTTPS://user:p4ss@github.com/acme/web.git', 'HTTPS://github.com/acme/web.git'],
    ['http://user:p4ss@host/acme/web.git', 'http://host/acme/web.git'],
    ['helper::https://user:p4ss@host/acme/web.git', 'helper::https://host/acme/web.git'],
    ['ssh://git:tok3n@github.com/acme/web.git', 'ssh://git@github.com/acme/web.git'],
    ['git+ssh://git:tok3n@github.com/acme/web.git', 'git+ssh://git@github.com/acme/web.git'],
    ['git:tok3n@github.com:acme/web.git', 'git@github.com:acme/web.git'],
    ['git:tok@3n@github.com:acme/web.git', 'git@github.com:acme/web.git'],
  ])('removes it from %s', (url, shared) => {
    expect(withoutUserPart(url)).toBe(shared);
  });

  it.each([
    'https://host/acme/web.git',
    'https://host/acme/a@b.git',
    'ssh://git@host:2222/acme/web',
    'git@github.com:acme/web.git',
    'host:acme/a@b.git',
    'host:a@b/web.git',
  ])('keeps %s', (url) => {
    expect(withoutUserPart(url)).toBe(url);
  });
});

describe('classifyOrigin: what init writes as the url of a project', () => {
  it('gives the URL of a host with no user part', () => {
    expect(classifyOrigin('https://user:p4ss@host/acme/web.git')).toEqual({
      kind: 'shareable',
      url: 'https://host/acme/web.git',
      name: 'web',
    });
    expect(classifyOrigin('http://host/acme/web.git')).toMatchObject({ kind: 'shareable', url: 'http://host/acme/web.git' });
  });

  it('reports a file URL as a local source', () => {
    expect(classifyOrigin('file:///srv/acme/web.git')).toEqual({ kind: 'file', url: 'file:///srv/acme/web.git', name: 'web' });
  });

  it.each([
    ['no origin', null],
    ['an empty origin', ''],
    ['a local path', '/srv/acme/web.git'],
    ['a relative path', '../web.git'],
  ])('reports %s as a value with no URL to share', (_name, origin) => {
    expect(classifyOrigin(origin)).toEqual({ kind: 'other' });
  });
});

describe('repoKeyOf', () => {
  it.each([
    'https://github.com/acme/web.git', 'https://github.com/Acme/Web/', 'https://me:secret@GitHub.com:443/acme/web', 'git@github.com:acme/web.git',
    'github.com:/acme/web', 'ssh://git@github.com/acme/web.git', 'ssh://git@github.com:22/acme/web', 'git://github.com/acme/web.git',
  ])('gives one text for each URL of a repo: %s', (url) => {
    expect(repoKeyOf(url)).toBe('github.com/acme/web');
  });

  it('keeps two repos apart', () => {
    const urls = [
      'https://host/acme/web', 'https://host/Acme/web', 'https://host/acme/web2', 'https://host/other/web', 'https://host:8443/acme/web',
      'https://other/acme/web', 'dean@host:acme/web', 'alex@host:acme/web', 'helper::https://host/acme/web', 'https://host',
    ];
    expect(new Set(urls.map(repoKeyOf)).size).toBe(urls.length);
  });

  it('never gives the form of a path', () => {
    for (const url of ['https:///acme/web', 'host:/', 'git@host:/srv/web']) expect(repoKeyOf(url).startsWith('/')).toBe(false);
  });
});
