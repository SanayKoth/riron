import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GLOBAL_STORE_BUDGET_BYTES,
  LOW_DISK_FLOOR_BYTES,
  StoreBusyError,
  captureSnapshot,
  cleanupIncompleteExports,
  directorySize,
  disposeSnapshot,
  exportSnapshot,
  freeSpaceBytes,
  purgeStore,
} from '../../src/index.js';
import type { Snapshot, StoreGuardOptions } from '../../src/index.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { listFiles } from '../helpers/tree.js';

const GB = 1024 ** 3;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function sampleRepo(): string {
  const repo = createRepo();
  writeRepoFile(repo, 'a.txt', 'a');
  writeRepoFile(repo, 'sub/deep/x.txt', 'x1');
  writeRepoFile(repo, 'sub/y.txt', 'y1');
  writeRepoFile(repo, 'z/q.txt', 'q1');
  commitAll(repo, 'init');
  writeRepoFile(repo, 'untracked.txt', 'untracked');
  return repo;
}

/** The files and contents of the working tree (the repository's own files, no .git). */
function workTree(repo: string): Record<string, string> {
  return Object.fromEntries(listFiles(repo).filter((f) => !f.startsWith('.git/')).map((f) => [f, readFileSync(join(repo, f), 'utf8')]));
}

function exported(dir: string): Record<string, string> {
  return Object.fromEntries(listFiles(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
}

/** Captures, exports and disposes; returns the export folder, the snapshot and the dispose result. */
async function captureExportDispose(repo: string, root: string, options: StoreGuardOptions = {}, extra: { snapshotsRoot?: string } = {}) {
  const dest = join(makeTempDir('riron-export-'), 'out');
  const snapshot = await captureSnapshot(repo, { objectRoot: root, ...extra });
  let exportError: unknown;
  try {
    await exportSnapshot(snapshot, dest);
  } catch (error) {
    exportError = error;
  }
  const result = await disposeSnapshot(snapshot, options);
  if (exportError !== undefined) throw exportError;
  return { dest, snapshot, result };
}

const objectFiles = (root: string) => listFiles(join(root, 'objects'));

describe('6. the store is reused across captures', () => {
  it('the first capture makes the store and objects.created; an identical capture writes nothing; one changed file adds its blob and trees only', async () => {
    const repo = sampleRepo();
    const root = join(makeTempDir('riron-objects-'), 'project');

    const first = await captureExportDispose(repo, root);
    expect(existsSync(join(root, 'objects.created'))).toBe(true);
    expect(Number.isNaN(Date.parse(readFileSync(join(root, 'objects.created'), 'utf8').trim()))).toBe(false);
    const afterFirst = objectFiles(root);
    expect(afterFirst).toHaveLength(5 + 4); // 5 blobs, 4 trees (root, sub, sub/deep, z)
    expect(exported(first.dest)).toEqual(workTree(repo));

    const second = await captureExportDispose(repo, root);
    expect(second.snapshot.treeId).toBe(first.snapshot.treeId);
    expect(objectFiles(root)).toEqual(afterFirst);
    expect(exported(second.dest)).toEqual(workTree(repo));

    writeRepoFile(repo, 'sub/deep/x.txt', 'x2 changed');
    const third = await captureExportDispose(repo, root);
    const afterThird = objectFiles(root);
    expect(afterThird).toHaveLength(afterFirst.length + 1 + 3); // the blob + root, sub and sub/deep trees
    expect(afterFirst.every((f) => afterThird.includes(f))).toBe(true);
    expect(exported(third.dest)).toEqual(workTree(repo));
  });

  it('a snapshot reports the blob bytes of its tree (treeBytes)', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', '12345');
    writeRepoFile(repo, 'b/c.txt', '1234567890');
    const { snapshot } = await captureExportDispose(repo, makeTempDir('riron-objects-'));
    expect(snapshot.treeBytes).toBe(15);
  });

  it('writes no stray temp files into the store', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    await captureExportDispose(repo, root);
    expect(objectFiles(root).every((f) => /^[0-9a-f]{2}\/[0-9a-f]{38}$/.test(f))).toBe(true);
  });
});

describe('7. purge rules after an export', () => {
  const storeGone = (root: string) => !existsSync(join(root, 'objects')) && !existsSync(join(root, 'objects.created'));

  it('over the cap: purged after the export, and the next capture rebuilds it and exports correctly', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const { dest, result } = await captureExportDispose(repo, root, { storeCapBytes: 10 });
    expect(exported(dest)).toEqual(workTree(repo)); // the export happened before the purge
    expect(result.purged).toEqual([root]);
    expect(storeGone(root)).toBe(true);
    expect(readdirSync(root).filter((n) => n.startsWith('objects.trash-'))).toEqual([]);
    expect(existsSync(join(root, 'objects.purge'))).toBe(false);

    const again = await captureExportDispose(repo, root);
    expect(exported(again.dest)).toEqual(workTree(repo));
    expect(objectFiles(root).length).toBeGreaterThan(0);
    expect(existsSync(join(root, 'objects.created'))).toBe(true);
  });

  it('the default cap is max(50 MB, 3 x tree bytes): a tiny store is under it', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const { result } = await captureExportDispose(repo, root);
    expect(result.purged).toEqual([]);
    expect(storeGone(root)).toBe(false);
  });

  it('3 x tree bytes raises the cap above 50 MB for a big tree (the cap formula)', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    // A tree that claims 100 MB of blobs lifts the cap to 300 MB: a 120 MB store is kept.
    const kept = await disposeSnapshot({ ...snapshot, treeBytes: 100 * 1024 ** 2 }, { storeSize: async () => 120 * 1024 ** 2 });
    expect(kept.purged).toEqual([]);
    const second = await captureSnapshot(repo, { objectRoot: root });
    const purged = await disposeSnapshot({ ...second, treeBytes: 1 }, { storeSize: async () => 120 * 1024 ** 2 });
    expect(purged.purged).toEqual([root]);
  });

  it('objects.created older than 7 days (injected clock): purged; younger: kept', async () => {
    const repo = sampleRepo();
    const old = makeTempDir('riron-objects-');
    expect((await captureExportDispose(repo, old, { now: Date.now() + 8 * DAY })).result.purged).toEqual([old]);
    expect(storeGone(old)).toBe(true);

    const young = makeTempDir('riron-objects-');
    expect((await captureExportDispose(repo, young, { now: Date.now() + 6 * DAY })).result.purged).toEqual([]);
    expect(storeGone(young)).toBe(false);
  });

  it('an unreadable objects.created does not purge or throw', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    writeFileSync(join(root, 'objects.created'), 'not a date');
    const result = await disposeSnapshot(snapshot);
    expect(result.purged).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

describe('8. concurrency and leases', () => {
  it('two captures started at the same moment both succeed, both exports are correct, no partial files are left', async () => {
    const repo = sampleRepo();
    const root = join(makeTempDir('riron-objects-'), 'project');
    const [one, two] = await Promise.all([captureExportDispose(repo, root), captureExportDispose(repo, root)]);
    expect(exported(one.dest)).toEqual(workTree(repo));
    expect(exported(two.dest)).toEqual(workTree(repo));
    expect(one.snapshot.treeId).toBe(two.snapshot.treeId);
    expect(objectFiles(root).every((f) => /^[0-9a-f]{2}\/[0-9a-f]{38}$/.test(f))).toBe(true);
    expect(readdirSync(join(root, 'objects.leases'))).toEqual([]);
  });

  it('a purge requested while another capture holds a live lease is skipped and the store survives', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const holder = await captureSnapshot(repo, { objectRoot: root });
    const other = await captureExportDispose(repo, root, { storeCapBytes: 1 });
    expect(other.result.purged).toEqual([]);
    expect(existsSync(join(root, 'objects'))).toBe(true);
    expect(existsSync(join(root, 'objects.purge'))).toBe(false);

    // The holder can still export from the surviving store; when it is done, the rule applies.
    const dest = join(makeTempDir('riron-export-'), 'out');
    await exportSnapshot(holder, dest);
    expect(exported(dest)).toEqual(workTree(repo));
    expect((await disposeSnapshot(holder, { storeCapBytes: 1 })).purged).toEqual([root]);
  });

  it('a capture that starts while objects.purge exists waits, then proceeds after the purge', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    writeFileSync(join(root, 'objects.purge'), 'a purge is running\n');
    let done = false;
    const capture = captureSnapshot(repo, { objectRoot: root }).then((snapshot) => {
      done = true;
      return snapshot;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(done).toBe(false);
    expect(existsSync(join(root, 'objects'))).toBe(false); // it has not touched the store
    expect(readdirSync(join(root, 'objects.leases'))).toEqual([]); // and holds no lease while it waits

    rmSync(join(root, 'objects.purge'));
    const snapshot = await capture;
    const dest = join(makeTempDir('riron-export-'), 'out');
    await exportSnapshot(snapshot, dest);
    await disposeSnapshot(snapshot);
    expect(exported(dest)).toEqual(workTree(repo));
  });

  it('a capture gives up with a clear error when the purge never ends, and leaves no lease', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    writeFileSync(join(root, 'objects.purge'), 'a purge is running\n');
    await expect(captureSnapshot(repo, { objectRoot: root, storeWaitMs: 300 })).rejects.toBeInstanceOf(StoreBusyError);
    expect(readdirSync(join(root, 'objects.leases'))).toEqual([]);
  });

  it('a purge that finds objects.purge from a running purge skips (busy)', async () => {
    const root = makeTempDir('riron-objects-');
    mkdirSync(join(root, 'objects'));
    writeFileSync(join(root, 'objects.purge'), 'running\n');
    expect(await purgeStore(root)).toBe('busy');
    expect(existsSync(join(root, 'objects'))).toBe(true);
    expect(existsSync(join(root, 'objects.purge'))).toBe(true);
  });

  it('a stale lease (dead pid) does not block a purge, and is removed', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    writeFileSync(join(root, 'objects.leases', `${dead}-abcdef`), 'x');
    const result = await disposeSnapshot(snapshot, { storeCapBytes: 1 });
    expect(result.purged).toEqual([root]);
    expect(readdirSync(join(root, 'objects.leases'))).toEqual([]);
  });

  it('a lease older than an hour does not block a purge even if its pid is alive; a young live one does', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    const old = join(root, 'objects.leases', `${process.pid}-oldoldold`);
    writeFileSync(old, 'x');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * MINUTE);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    writeFileSync(join(root, 'objects.leases', `${process.pid}-young`), 'x');
    expect(await purgeStore(root)).toBe('in-use');
    expect(existsSync(old)).toBe(false); // the old one was removed, the young one blocked
    await disposeSnapshot(snapshot);
    expect(await purgeStore(root)).toBe('in-use');
    rmSync(join(root, 'objects.leases', `${process.pid}-young`));
    expect(await purgeStore(root)).toBe('purged');
  });

  it('captures racing against repeated purges always see a whole store: every export is correct', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    let stop = false;
    const purger = (async () => {
      let purges = 0;
      while (!stop) {
        if ((await purgeStore(root)) === 'purged') purges += 1;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return purges;
    })();
    try {
      for (let round = 0; round < 3; round++) {
        const runs = await Promise.all([1, 2, 3].map(() => captureExportDispose(repo, root)));
        for (const run of runs) expect(exported(run.dest)).toEqual(workTree(repo));
      }
    } finally {
      stop = true;
    }
    await purger;
    expect(existsSync(join(root, 'objects.purge'))).toBe(false);
  });
});

describe('9. leftovers of a killed engine', () => {
  it('a stale objects.purge (over 10 minutes) and any objects.trash-* folder are removed; a fresh marker stays', async () => {
    const dir = makeTempDir('riron-exports-');
    mkdirSync(join(dir, 'objects.trash-abc', 'ab'), { recursive: true });
    writeFileSync(join(dir, 'objects.trash-abc', 'ab', 'obj'), 'x');
    writeFileSync(join(dir, 'objects.purge'), 'x');
    const old = new Date(Date.now() - 11 * MINUTE);
    utimesSync(join(dir, 'objects.purge'), old, old);
    mkdirSync(join(dir, 'objects'));

    await cleanupIncompleteExports(dir);
    expect(readdirSync(dir)).toEqual(['objects']);

    writeFileSync(join(dir, 'objects.purge'), 'fresh');
    await cleanupIncompleteExports(dir);
    expect(readdirSync(dir).sort()).toEqual(['objects', 'objects.purge']);
  });

  it('a capture that finds a stale objects.purge removes it and proceeds; a purge takes over a stale marker', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    writeFileSync(join(root, 'objects.purge'), 'x');
    const old = new Date(Date.now() - 11 * MINUTE);
    utimesSync(join(root, 'objects.purge'), old, old);
    const { dest } = await captureExportDispose(repo, root);
    expect(exported(dest)).toEqual(workTree(repo));
    expect(existsSync(join(root, 'objects.purge'))).toBe(false);

    writeFileSync(join(root, 'objects.purge'), 'x');
    utimesSync(join(root, 'objects.purge'), old, old);
    expect(await purgeStore(root)).toBe('purged');
  });

  it('.objects-* folders of Task 6b: an old one is still removed, a fresh one is kept', async () => {
    const dir = makeTempDir('riron-exports-');
    mkdirSync(join(dir, '.objects-old'));
    mkdirSync(join(dir, '.objects-new'));
    const old = new Date(Date.now() - 2 * 60 * MINUTE);
    utimesSync(join(dir, '.objects-old'), old, old);
    await cleanupIncompleteExports(dir);
    expect(readdirSync(dir)).toEqual(['.objects-new']);
  });
});

describe('9b. global budget across project stores', () => {
  /** A fake project folder with a store, a lastUsed time (minutes ago; null = none) and a size. */
  function makeProject(snapshotsRoot: string, name: string, minutesAgo: number | null): string {
    const root = join(snapshotsRoot, name);
    mkdirSync(join(root, 'objects', 'ab'), { recursive: true });
    writeFileSync(join(root, 'objects', 'ab', 'obj'), name);
    if (minutesAgo !== null) {
      writeFileSync(join(root, 'objects.lastUsed'), 'x');
      const when = new Date(Date.now() - minutesAgo * MINUTE);
      utimesSync(join(root, 'objects.lastUsed'), when, when);
    }
    return root;
  }

  /** Runs the guards for a real capture of project C, with injected store sizes (by project name). */
  async function run(sizes: Record<string, number>, setup: (snapshotsRoot: string) => void, budget = 100) {
    const snapshotsRoot = makeTempDir('riron-snapshots-');
    setup(snapshotsRoot);
    const repo = sampleRepo();
    const c = join(snapshotsRoot, 'C');
    const snapshot = await captureSnapshot(repo, { objectRoot: c, snapshotsRoot });
    const result = await disposeSnapshot(snapshot, {
      globalBudgetBytes: budget,
      storeSize: async (storeDir) => sizes[basename(dirname(storeDir))] ?? 0,
      freeSpaceBytes: async () => 100 * GB,
    });
    const alive = (name: string) => existsSync(join(snapshotsRoot, name, 'objects'));
    return { snapshotsRoot, result, alive };
  }

  it('A (oldest) is purged first; B only if still over; C is kept while the others can free enough', async () => {
    const setup = (root: string) => {
      makeProject(root, 'A', 300);
      makeProject(root, 'B', 200);
    };
    const one = await run({ A: 60, B: 30, C: 30 }, setup);
    expect([one.alive('A'), one.alive('B'), one.alive('C')]).toEqual([false, true, true]);

    const two = await run({ A: 60, B: 60, C: 60 }, setup);
    expect([two.alive('A'), two.alive('B'), two.alive('C')]).toEqual([false, false, true]);
    expect(two.result.warnings).toEqual([]);
  });

  it('a store with a live lease is skipped even when it is the oldest', async () => {
    const { alive } = await run({ A: 60, B: 60, C: 10 }, (root) => {
      const a = makeProject(root, 'A', 300);
      makeProject(root, 'B', 200);
      mkdirSync(join(a, 'objects.leases'));
      writeFileSync(join(a, 'objects.leases', `${process.pid}-live`), 'x');
    });
    expect([alive('A'), alive('B'), alive('C')]).toEqual([true, false, true]);
  });

  it('when only C is left and still over budget, C is purged', async () => {
    const { alive, result } = await run({ C: 200 }, () => {});
    expect(alive('C')).toBe(false);
    expect(result.purged).toHaveLength(1);
  });

  it('C goes last even if it is the oldest; with live others it is purged only when still over', async () => {
    const { alive } = await run({ A: 60, B: 60, C: 60 }, (root) => {
      const a = makeProject(root, 'A', 300);
      const b = makeProject(root, 'B', 200);
      for (const dir of [a, b]) {
        mkdirSync(join(dir, 'objects.leases'));
        writeFileSync(join(dir, 'objects.leases', `${process.pid}-live`), 'x');
      }
    });
    expect([alive('A'), alive('B'), alive('C')]).toEqual([true, true, false]);
  });

  it('a store without objects.lastUsed counts as oldest and goes first', async () => {
    const { alive } = await run({ A: 60, B: 60, C: 10 }, (root) => {
      makeProject(root, 'A', 300); // old, but has a lastUsed
      makeProject(root, 'B', null); // never recorded
    });
    expect([alive('A'), alive('B'), alive('C')]).toEqual([true, false, true]);
  });

  it('under budget: nothing is purged; the real defaults are 2 GB and 5 GB', async () => {
    const { alive } = await run({ A: 20, B: 20, C: 20 }, (root) => {
      makeProject(root, 'A', 300);
      makeProject(root, 'B', 200);
    });
    expect([alive('A'), alive('B'), alive('C')]).toEqual([true, true, true]);
    expect(GLOBAL_STORE_BUDGET_BYTES).toBe(2 * GB);
    expect(LOW_DISK_FLOOR_BYTES).toBe(5 * GB);
  });

  it('each capture refreshes objects.lastUsed', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    await captureExportDispose(repo, root);
    const past = new Date(Date.now() - 60 * MINUTE);
    utimesSync(join(root, 'objects.lastUsed'), past, past);
    await captureExportDispose(repo, root);
    expect(Date.now() - statSync(join(root, 'objects.lastUsed')).mtimeMs).toBeLessThan(5 * MINUTE);
  });
});

describe('9c. low-disk floor', () => {
  const lowDisk = (free: number): StoreGuardOptions => ({ freeSpaceBytes: async () => free });

  it('4 GB free: this project store is purged after the export and the warning is returned', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const { dest, result } = await captureExportDispose(repo, root, lowDisk(4 * GB));
    expect(exported(dest)).toEqual(workTree(repo));
    expect(result.warnings).toEqual(["low disk space (4 GB free): Riron's object store for this project was cleared; the next snapshot rebuilds it"]);
    expect(result.purged).toEqual([root]);
    expect(existsSync(join(root, 'objects'))).toBe(false);
  });

  it('6 GB free: kept, no warning', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const { result } = await captureExportDispose(repo, root, lowDisk(6 * GB));
    expect(result.warnings).toEqual([]);
    expect(result.purged).toEqual([]);
    expect(existsSync(join(root, 'objects'))).toBe(true);
  });

  it('with a live lease from another capture: not purged, and the warning says so', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const other = await captureSnapshot(repo, { objectRoot: root });
    const { result } = await captureExportDispose(repo, root, lowDisk(4.5 * GB));
    expect(result.warnings).toEqual(["low disk space (4.5 GB free): Riron's object store for this project is in use and was not cleared"]);
    expect(result.purged).toEqual([]);
    expect(existsSync(join(root, 'objects'))).toBe(true);
    await disposeSnapshot(other);
  });

  it('a cap purge and the floor together report one clear message and one purge', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const { result } = await captureExportDispose(repo, root, { ...lowDisk(1 * GB), storeCapBytes: 1 });
    expect(result.purged).toEqual([root]);
    expect(result.warnings).toHaveLength(1);
  });

  it('the real statfs and directory walk work', async () => {
    expect(await freeSpaceBytes(makeTempDir())).toBeGreaterThan(0);
    const dir = makeTempDir();
    writeRepoFile(dir, 'a', '12345');
    writeRepoFile(dir, 'b/c', '1234567');
    expect(await directorySize(dir)).toBe(12);
    expect(await directorySize(join(dir, 'missing'))).toBe(0);
  });
});

describe('housekeeping failures never throw out of disposeSnapshot', () => {
  it('returns a warning instead', async () => {
    const repo = sampleRepo();
    const root = makeTempDir('riron-objects-');
    const snapshot: Snapshot = await captureSnapshot(repo, { objectRoot: root });
    const result = await disposeSnapshot(snapshot, {
      freeSpaceBytes: async () => {
        throw new Error('statfs exploded');
      },
    });
    expect(result.warnings).toEqual(['object store housekeeping failed: statfs exploded']);
    expect(readdirSync(join(root, 'objects.leases'))).toEqual([]);
  });
});
