import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LOCKFILE_UNREADABLE, UnsupportedLockfile, comparePnpmLocks, parseDocuments, readPnpmLock } from '../../src/checks/pnpm-lock.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'pnpm');
// Real files from this repo (pnpm 12.21.0, lockfileVersion '9.0'): the project lockfile has an extra environment document.
const projectText = readFileSync(join(fixtures, 'pnpm-lock.yaml'), 'utf8');
const currentText = readFileSync(join(fixtures, 'current-lock.yaml'), 'utf8');

const HEAD = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\n";
const unreadable = (text: string): string => {
  try {
    readPnpmLock(text);
  } catch (error) {
    expect(error).toBeInstanceOf(UnsupportedLockfile);
    return (error as Error).message;
  }
  throw new Error('expected the reader to refuse this lockfile');
};

describe('the pnpm lockfile reader, on the real files', () => {
  it('reads the project lockfile (environment document plus dependency document) and the installed lockfile', () => {
    const project = readPnpmLock(projectText);
    const current = readPnpmLock(currentText);
    expect([...project.importers.keys()]).toEqual(['.', 'packages/engine']);
    expect(project.importers.get('packages/engine')?.get('devDependencies/vitest')?.version).toMatch(/^5\.1\.0\(/);
    expect(project.packages.size).toBeGreaterThan(100);
    expect(project.snapshots.size).toBeGreaterThan(100);
    expect(project.packages.size).toBe(current.packages.size);
  });

  it('compares the two files as semantically equal, although their layout differs (the environment document is left out)', () => {
    expect(projectText).not.toBe(currentText);
    expect(projectText.split('\n').filter((line) => line === '---')).toHaveLength(2);
    expect(currentText).not.toContain('---');
    expect(comparePnpmLocks(readPnpmLock(projectText), readPnpmLock(currentText))).toBeNull();
  });

  it('classifies the first document as the environment document: its packages are not in the comparison', () => {
    const project = readPnpmLock(projectText);
    expect([...project.packages.keys()].some((key) => key.startsWith('@pnpm/exe.'))).toBe(false);
    expect(project.importers.get('.')?.size).toBe(0);
  });

  it('sees a changed integrity, a changed installed version, a missing package and a missing importer', () => {
    const project = readPnpmLock(projectText);
    const integrity = /integrity: (sha512-[A-Za-z0-9+/=]+)/.exec(currentText)?.[1] as string;
    const tampered = currentText.replace(integrity, `${integrity.slice(0, -4)}AAAA`);
    expect(comparePnpmLocks(project, readPnpmLock(tampered))).toMatch(/^package .* differs/);
    expect(comparePnpmLocks(project, readPnpmLock(currentText.replace('version: 7.0.2', 'version: 7.0.1')))).toMatch(/typescript is 7\.0\.1, the lockfile says 7\.0\.2/);
    expect(comparePnpmLocks(project, readPnpmLock(currentText.replace(/\n {2}tinyexec@1\.3\.1: \{\}\n/, '\n')))).toMatch(/snapshot tinyexec@1\.3\.1 is only in the project lockfile/);
    expect(comparePnpmLocks(project, readPnpmLock(currentText.replace('  packages/engine:', '  packages/other:')))).toMatch(/importer packages\/engine is only in the project lockfile/);
  });
});

describe('the pnpm lockfile reader fails closed', () => {
  const body = "importers:\n\n  .: {}\n\npackages: {}\n\nsnapshots: {}\n";

  it('reads a minimal lockfile', () => {
    const lock = readPnpmLock(HEAD + body);
    expect(lock.importers.size).toBe(1);
  });

  it('refuses an anchor with an alias', () => {
    expect(unreadable(`${HEAD}importers:\n\n  .:\n    dependencies:\n      a: &shared\n        specifier: 1.0.0\n        version: 1.0.0\n      b: *shared\n\npackages: {}\n\nsnapshots: {}\n`)).toContain(LOCKFILE_UNREADABLE);
  });

  it('refuses a block scalar', () => {
    expect(unreadable(`${HEAD}importers:\n\n  .: {}\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-x}\n    deprecated: |\n      use b\n\nsnapshots: {}\n`)).toContain(LOCKFILE_UNREADABLE);
    expect(unreadable(`${HEAD}importers:\n\n  .: {}\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-x}\n    deprecated: >-\n      use b\n\nsnapshots: {}\n`)).toContain(LOCKFILE_UNREADABLE);
  });

  it.each([
    ['a tag', `${HEAD}importers:\n\n  .: !!map {}\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a complex key', `${HEAD}importers:\n\n  ? .\n  : {}\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a tab', `${HEAD}importers:\n\n  .:\t{}\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a comment', `${HEAD}importers:\n\n  .: {} # root\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a duplicate key', `${HEAD}importers:\n\n  .: {}\n\npackages: {}\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a duplicate key in a flow mapping', `${HEAD}importers:\n\n  .: {}\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-x, integrity: sha512-y}\n\nsnapshots: {}\n`],
    ['unexpected indentation', `${HEAD}importers:\n\n  .: {}\n\n packages: {}\n\nsnapshots: {}\n`],
    ['a deeper line under a scalar', `${HEAD}importers:\n\n  .: {}\n\npackages: {}\n    extra: 1\n\nsnapshots: {}\n`],
    ['a multi-line flow collection', `${HEAD}importers:\n\n  .: {\n  }\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a multi-line quoted string', `${HEAD}importers:\n\n  .: {}\n\npackages:\n\n  'a@1.0.0:\n    x'\n\nsnapshots: {}\n`],
    ['a double-quoted escape', `${HEAD}importers:\n\n  .: {}\n\npackages:\n\n  "a\\u0041@1.0.0":\n    resolution: {integrity: sha512-x}\n\nsnapshots: {}\n`],
    ['an empty value', `${HEAD}importers:\n\n  .:\n\npackages: {}\n\nsnapshots: {}\n`],
    ['a key without a value separator', `${HEAD}importers:\n\n  .: {}\n\npackages {}\n\nsnapshots: {}\n`],
    ['a sequence item where a key is expected', `${HEAD}importers:\n\n  .: {}\n\n- x\n\npackages: {}\n\nsnapshots: {}\n`],
    ['carriage returns', `${HEAD}importers:\r\n\r\n  .: {}\r\n\r\npackages: {}\r\n\r\nsnapshots: {}\r\n`],
    ['an end-of-document marker', `${HEAD}importers:\n\n  .: {}\n\npackages: {}\n\nsnapshots: {}\n...\n`],
  ])('refuses %s', (_name, text) => {
    expect(unreadable(text)).toContain(LOCKFILE_UNREADABLE);
  });

  it('refuses any lockfileVersion other than the tested one', () => {
    expect(unreadable((HEAD + body).replace("'9.0'", "'9.1'"))).toContain('lockfileVersion');
    expect(unreadable((HEAD + body).replace("'9.0'", "'6.0'"))).toContain('lockfileVersion');
    expect(unreadable((HEAD + body).replace("lockfileVersion: '9.0'\n", ''))).toContain('lockfileVersion');
  });

  it('refuses top-level keys it was not tested with, and unknown importer keys', () => {
    expect(unreadable(`${HEAD + body}overrides:\n  a: 1.0.0\n`)).toContain('top-level keys');
    expect(unreadable(`${HEAD}importers:\n\n  .:\n    dependenciesMeta:\n      a:\n        injected: true\n\npackages: {}\n\nsnapshots: {}\n`)).toContain('dependenciesMeta');
  });

  it('refuses documents it cannot classify: two dependency documents, an environment document with other keys, an empty document', () => {
    expect(unreadable(`---\n${HEAD}${body}---\n${HEAD}${body}`)).toContain('documents');
    const env = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.21.0\n        version: 12.21.0\n\npackages: {}\n\nsnapshots: {}\n";
    expect(readPnpmLock(`---\n${env}\n---\n${HEAD}${body}`).importers.size).toBe(1);
    expect(unreadable(`---\n${env.replace('importers:', 'settings:\n  autoInstallPeers: true\n\nimporters:')}\n---\n${HEAD}${body}`)).toContain('documents'); // looks like a second dependency document
    expect(unreadable(`---\n${env}\n---\n${env}\n---\n${HEAD}${body}`)).toContain('documents');
    expect(unreadable(`${HEAD}${body}---\n`)).toContain('empty document');
    expect(unreadable(`---\n${env}`)).toContain('documents'); // no dependency document at all
  });

  it('parses flow collections, quoted scalars and block sequences as pnpm writes them', () => {
    const [doc] = parseDocuments("a:\n  b: {c: 'it''s', d: [x, 'y z'], e: {}}\n  f: [arm64]\n  g:\n    - msw\n    - '@x/y'\n");
    expect(doc?.get('a')).toEqual(new Map<string, unknown>([
      ['b', new Map<string, unknown>([['c', "it's"], ['d', ['x', 'y z']], ['e', new Map()]])],
      ['f', ['arm64']],
      ['g', ['msw', '@x/y']],
    ]));
  });

  it('is a small module', () => {
    const lines = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'checks', 'pnpm-lock.ts'), 'utf8').split('\n').length;
    expect(lines).toBeLessThanOrEqual(300);
  });
});
