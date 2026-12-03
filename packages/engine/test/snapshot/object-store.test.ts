import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureSnapshot,
  cleanupIncompleteExports,
  disposeSnapshot,
  exportSnapshot,
} from '../../src/index.js';
import { diffProject } from '../../src/diff/index.js';
import { buildGitEnv } from '../../src/git/run.js';
import { exportReference, resolveReference } from '../../src/reference/index.js';
import { projectFolderName } from '../../src/watch/index.js';
import { commitAll, createRepo, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { backdate, listDirFull } from '../helpers/gitdir.js';
import { listFiles } from '../helpers/tree.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A repo with tracked, staged, unstaged and untracked changes. */
function messyRepo(): string {
  const repo = createRepo();
  writeRepoFile(repo, 'tracked.txt', 'v1');
  writeRepoFile(repo, 'untouched.txt', 'same');
  commitAll(repo, 'init');
  writeRepoFile(repo, 'tracked.txt', 'v2 (unstaged)');
  writeRepoFile(repo, 'staged.txt', 'staged');
  git(repo, ['add', 'staged.txt']);
  writeRepoFile(repo, 'untracked.txt', 'untracked');
  writeRepoFile(repo, 'sub/deep/untracked.txt', 'deep');
  return repo;
}

const commonDir = (repo: string) =>
  resolve(repo, git(repo, ['rev-parse', '--git-common-dir']).stdout.trim());

function makeLoose(repo: string): void {
  // Nothing to do: freshly made objects are loose.
  expect(git(repo, ['count-objects', '-v']).stdout).toMatch(/^count: [1-9]/m);
}

function makePacked(repo: string): void {
  git(repo, ['gc', '-q']);
  expect(git(repo, ['count-objects', '-v']).stdout).toMatch(/^packs: [1-9]/m);
}

describe.each([
  ['loose', makeLoose],
  ['packed (git gc)', makePacked],
])('snapshots never write into the repository: %s objects', (_name, prepare) => {
  it('1. every file and folder under .git is identical, timestamps included (two captures, export, dispose, reference export)', async () => {
    const repo = messyRepo();
    prepare(repo);
    const dir = commonDir(repo);
    // Old mtimes everywhere, so that any "freshening" (mtime := now) would show.
    backdate(dir);
    const root = makeTempDir('riron-objects-');
    const home = makeTempDir('riron-home-');
    const before = listDirFull(dir);
    expect(before.some((entry) => entry.path.startsWith('objects/'))).toBe(true);

    const dest1 = join(makeTempDir('riron-export-'), 'out');
    const first = await captureSnapshot(repo, { objectRoot: root });
    expect(first.objectDir).toBe(join(root, 'objects'));
    await exportSnapshot(first, dest1);
    await disposeSnapshot(first);

    // A further change; some objects (the unchanged blobs) are now already in the store.
    writeRepoFile(repo, 'tracked.txt', 'v3 (changed again)');
    writeRepoFile(repo, 'untracked.txt', 'untracked');
    const dest2 = join(makeTempDir('riron-export-'), 'out');
    const second = await captureSnapshot(repo, { objectRoot: root });
    await exportSnapshot(second, dest2);
    await disposeSnapshot(second);

    await exportReference(repo, 'HEAD', home);

    expect(listDirFull(dir)).toEqual(before);
    expect(listFiles(dest1)).toEqual(['staged.txt', 'sub/deep/untracked.txt', 'tracked.txt', 'untouched.txt', 'untracked.txt']);
    expect(readFileSync(join(dest2, 'tracked.txt'), 'utf8')).toBe('v3 (changed again)');
  });
});

describe('snapshots never write into the repository: other layouts', () => {
  it('2. a linked worktree: the common dir is identical, timestamps included', async () => {
    const repo = messyRepo();
    const worktree = join(makeTempDir('riron-wt-'), 'wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'other', worktree]);
    writeRepoFile(worktree, 'wt-untracked.txt', 'only in the worktree');
    writeRepoFile(worktree, 'untouched.txt', 'changed in the worktree');
    const root = makeTempDir('riron-objects-');
    const dest = join(makeTempDir('riron-export-'), 'out');
    const dir = commonDir(worktree);
    expect(dir).toBe(commonDir(repo));
    backdate(dir);
    const before = listDirFull(dir);

    const snapshot = await captureSnapshot(worktree, { objectRoot: root });
    try {
      await exportSnapshot(snapshot, dest);
    } finally {
      await disposeSnapshot(snapshot);
    }

    expect(listDirFull(dir)).toEqual(before);
    expect(readFileSync(join(dest, 'untouched.txt'), 'utf8')).toBe('changed in the worktree');
    expect(readFileSync(join(dest, 'wt-untracked.txt'), 'utf8')).toBe('only in the worktree');
  });

  it('3. a --shared clone: capture and export succeed with no alternates set by Riron; both git dirs are identical', async () => {
    const source = createRepo();
    writeRepoFile(source, 'only-in-source.txt', 'its blob lives in the source repository only');
    writeRepoFile(source, 'b.txt', 'b1');
    commitAll(source, 'init');
    const clone = join(makeTempDir('riron-clone-'), 'clone');
    git(source, ['clone', '-q', '--shared', source, clone]);
    const alternatesFile = join(clone, '.git', 'objects', 'info', 'alternates');
    expect(existsSync(alternatesFile)).toBe(true);
    writeRepoFile(clone, 'b.txt', 'b2 modified in the clone');
    writeRepoFile(clone, 'c.txt', 'untracked in the clone');
    const root = makeTempDir('riron-objects-');
    const dest = join(makeTempDir('riron-export-'), 'out');
    backdate(join(clone, '.git'));
    backdate(join(source, '.git'));
    const cloneBefore = listDirFull(join(clone, '.git'));
    const sourceBefore = listDirFull(join(source, '.git'));

    const snapshot = await captureSnapshot(clone, { objectRoot: root });
    try {
      // Unchanged blobs are hashed from the working tree and written to the store like any other.
      expect('alternateObjectDirs' in snapshot).toBe(false);
      expect(snapshot.objectDir).toBe(join(root, 'objects'));
      expect(listFiles(snapshot.objectDir as string)).toHaveLength(4); // 3 blobs + the root tree
      await exportSnapshot(snapshot, dest);
    } finally {
      await disposeSnapshot(snapshot);
    }

    expect(listFiles(dest)).toEqual(['b.txt', 'c.txt', 'only-in-source.txt']);
    expect(readFileSync(join(dest, 'b.txt'), 'utf8')).toBe('b2 modified in the clone');
    expect(readFileSync(alternatesFile, 'utf8')).toBe(`${join(source, '.git', 'objects')}\n`);
    expect(listDirFull(join(clone, '.git'))).toEqual(cloneBefore);
    expect(listDirFull(join(source, '.git'))).toEqual(sourceBefore);
  });

  it.each([
    ['loose', makeLoose],
    ['packed', makePacked],
  ])('5. reference export and resolveReference never freshen an object (%s)', async (_name, prepare) => {
    const repo = messyRepo();
    commitAll(repo, 'second'); // a commit that also has history behind it
    prepare(repo);
    const dir = commonDir(repo);
    const objectsDir = join(dir, 'objects');
    const past = new Date('2020-01-01T00:00:00Z');
    // Every object file (loose objects and packs) gets a fixed mtime in the past.
    const setObjectTimes = (folder: string): void => {
      for (const name of readdirSync(folder)) {
        const full = join(folder, name);
        if (statSync(full).isDirectory()) setObjectTimes(full);
        else utimesSync(full, past, past);
      }
    };
    setObjectTimes(objectsDir);
    const objectMtimes = () => listDirFull(objectsDir).filter((e) => e.type === 'file').map((e) => [e.path, e.mtimeNs]);
    const before = listDirFull(dir);
    const mtimesBefore = objectMtimes();
    expect(mtimesBefore.length).toBeGreaterThan(0);
    expect(mtimesBefore.every(([, t]) => t === BigInt(past.getTime()) * 1_000_000n)).toBe(true);

    const home = makeTempDir('riron-home-');
    const exported = await exportReference(repo, 'HEAD', home);
    const resolved = await resolveReference({ projectRoot: repo, home });
    expect(resolved.exportDir).toBe(exported.exportDir);
    expect(listFiles(exported.exportDir)).toEqual(['staged.txt', 'tracked.txt', 'untouched.txt', 'untracked.txt', 'sub/deep/untracked.txt'].sort());

    expect(objectMtimes()).toEqual(mtimesBefore);
    expect(listDirFull(dir)).toEqual(before);

    // Positive control: this check does see a freshen. Writing an object that already exists
    // (git hash-object -w) touches its file, so the listing differs afterwards.
    writeRepoFile(repo, 'same-as-tracked.txt', readFileSync(join(repo, 'tracked.txt')));
    git(repo, ['hash-object', '-w', 'same-as-tracked.txt']);
    expect(objectMtimes()).not.toEqual(mtimesBefore);
  });
});

describe('object store lifecycle and environment', () => {
  it('4a. the store is <objectRoot>/objects (private, persistent); the lease is gone after disposeSnapshot', async () => {
    const repo = messyRepo();
    const root = join(makeTempDir('riron-objects-'), 'project');
    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    const dir = snapshot.objectDir as string;
    expect(dir).toBe(join(root, 'objects'));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(listFiles(dir).length).toBeGreaterThan(0);
    expect(existsSync(join(root, 'objects.created'))).toBe(true);
    expect(readdirSync(join(root, 'objects.leases'))).toHaveLength(1);
    // A function root gets the repository root.
    const seen: string[] = [];
    const second = await captureSnapshot(repo, { objectRoot: (repoRoot) => (seen.push(repoRoot), root) });
    expect(seen).toEqual([snapshot.repoRoot]);
    expect(readdirSync(join(root, 'objects.leases'))).toHaveLength(2);

    await disposeSnapshot(snapshot);
    await disposeSnapshot(snapshot); // twice is fine
    expect(readdirSync(join(root, 'objects.leases'))).toHaveLength(1);
    await disposeSnapshot(second);
    expect(readdirSync(join(root, 'objects.leases'))).toEqual([]);
    expect(existsSync(dir)).toBe(true); // the store stays for the next capture
    expect(readdirSync(root).sort()).toEqual(['objects', 'objects.created', 'objects.lastUsed', 'objects.leases']);
  });

  it('4b. the default root is tempRoot; a capture that fails leaves no lease behind', async () => {
    const repo = messyRepo();
    const tempRoot = makeTempDir('riron-temp-');
    const snapshot = await captureSnapshot(repo, { tempRoot });
    expect(snapshot.objectDir).toBe(join(tempRoot, 'objects'));
    await disposeSnapshot(snapshot);

    const emptyRoot = makeTempDir('riron-temp-');
    await expect(captureSnapshot(makeTempDir('riron-not-a-repo-'), { tempRoot: emptyRoot })).rejects.toThrow();
    expect(readdirSync(emptyRoot)).toEqual([]);
  });

  it('4c. the lease is gone when the export throws (the caller disposes in finally); the store stays', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    // A project file named like Riron's marker makes exportSnapshot throw.
    writeRepoFile(repo, '.riron-incomplete', 'clash');
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');
    const projectDir = join(home, 'snapshots', projectFolderName(repo));

    await expect(
      diffProject({ home, projectRoot: repo, recipe: { command: ['node', 'x.js'], ready: { kind: 'http' } } }),
    ).rejects.toThrow(/\.riron-incomplete/);
    expect(readdirSync(join(projectDir, 'objects.leases'))).toEqual([]);
    expect(existsSync(join(projectDir, 'objects'))).toBe(true);
    expect(readdirSync(projectDir).filter((name) => name.startsWith('.objects-'))).toEqual([]);
  });

  it('4d. a stale .objects-* folder (over 1 hour) is removed by the export cleanup; a fresh one is kept', async () => {
    const root = makeTempDir('riron-exports-');
    const stale = join(root, '.objects-stale');
    const fresh = join(root, '.objects-fresh');
    const other = join(root, 'not-ours');
    for (const dir of [stale, fresh, other]) mkdirSync(join(dir, 'ab'), { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    utimesSync(other, twoHoursAgo, twoHoursAgo);

    expect(await cleanupIncompleteExports(root)).toEqual([]);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('4e. buildGitEnv ignores inherited object variables and sets them only when asked', () => {
    const inherited = { GIT_OBJECT_DIRECTORY: '/evil/objects', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/evil/alt', PATH: '/usr/bin' };
    const plain = buildGitEnv(undefined, inherited);
    expect('GIT_OBJECT_DIRECTORY' in plain).toBe(false);
    expect('GIT_ALTERNATE_OBJECT_DIRECTORIES' in plain).toBe(false);
    expect(plain.PATH).toBe('/usr/bin');

    const set = buildGitEnv(undefined, inherited, { objectDir: '/riron/objects' });
    expect(set.GIT_OBJECT_DIRECTORY).toBe('/riron/objects');
    expect('GIT_ALTERNATE_OBJECT_DIRECTORIES' in set).toBe(false); // Riron never sets alternates
  });

  it('4f. inherited GIT_OBJECT_DIRECTORY in process.env is ignored by a real capture', async () => {
    const repo = messyRepo();
    const decoy = makeTempDir('riron-decoy-');
    const root = makeTempDir('riron-objects-');
    vi.stubEnv('GIT_OBJECT_DIRECTORY', decoy);
    vi.stubEnv('GIT_ALTERNATE_OBJECT_DIRECTORIES', decoy);
    const dir = commonDir(repo);
    backdate(dir);
    const before = listDirFull(dir);

    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    const dest = join(makeTempDir('riron-export-'), 'out');
    await exportSnapshot(snapshot, dest);
    await disposeSnapshot(snapshot);

    expect(readdirSync(decoy)).toEqual([]);
    expect(listDirFull(dir)).toEqual(before);
    expect(listFiles(dest)).toContain('untracked.txt');
  });
});
