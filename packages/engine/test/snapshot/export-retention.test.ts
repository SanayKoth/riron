import { spawnSync } from 'node:child_process';
import { cp, readFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXPORT_LEASES_DIR,
  EXPORT_PURGE_MARKER,
  EXPORT_STATE_FILE,
  EXPORT_TMP_PREFIX,
  ExportBuildingError,
  EXPORT_TRASH_PREFIX,
  LEASE_HEARTBEAT_MS,
  acquireExport,
  activeLeaseHeartbeats,
  applyExportRetention,
  cleanupExportLeftovers,
  heartbeatIntervalFromEnv,
  readExportState,
  recordExportState,
  releaseExport,
  startLeaseHeartbeat,
  useExport,
} from '../../src/snapshot/export-retention.js';
import type { ExportRetentionOptions } from '../../src/snapshot/export-retention.js';
import { ExportBusyError, cleanupIncompleteExports } from '../../src/index.js';
import { LEASE_MAX_AGE_MS } from '../../src/snapshot/store.js';
import { exportReference } from '../../src/reference/index.js';
import { projectFolderName } from '../../src/index.js';
import { commitAll, createRepo, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { listDirFull } from '../helpers/gitdir.js';

const GB = 1024 ** 3;
const MINUTE = 60_000;
const BASE = Date.parse('2026-06-01T00:00:00Z');

const treeId = (n: number): string => n.toString(16).padStart(40, '0');

/** A complete export folder with one file, "last used" `ageMs` ago... counted from BASE: larger n is newer. */
function makeExport(projectDir: string, id: string, lastUsedMs: number, content = id): string {
  const dir = join(projectDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'file.txt'), content);
  utimesSync(dir, new Date(lastUsedMs), new Date(lastUsedMs));
  return dir;
}

/** Retention options that never look at the real disk or measure real sizes. */
const quiet = (extra: ExportRetentionOptions = {}): ExportRetentionOptions => ({
  freeSpaceBytes: async () => 100 * GB,
  exportSize: async () => 1,
  ...extra,
});

const exportNames = (projectDir: string): string[] => readdirSync(projectDir).filter((name) => /^[0-9a-f]{40}$/.test(name)).sort();
const idsOf = (removed: string[]): string[] => removed.map((dir) => dir.slice(-40)).sort();

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const leaseFilesFor = (projectDir: string, id: string): string[] => {
  const dir = join(projectDir, EXPORT_LEASES_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(`${id}.`)) : [];
};

/** The 4b invariant: whenever a lease on `id` is on disk (and has been acquired), the export exists and is not in the trash. */
function expectLeaseImpliesExport(projectDir: string, id: string): void {
  if (leaseFilesFor(projectDir, id).length === 0) return;
  expect(existsSync(join(projectDir, id))).toBe(true);
  expect(readdirSync(projectDir).filter((name) => name.startsWith(EXPORT_TRASH_PREFIX))).toEqual([]);
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('export retention: the rule', () => {
  it('1. by count: the newest 10 are kept; protected exports count toward the 10', async () => {
    const projectDir = makeTempDir('riron-project-');
    for (let i = 0; i < 14; i++) makeExport(projectDir, treeId(i), BASE + i * 1000); // 13 is the newest

    const first = await applyExportRetention(projectDir, quiet());
    expect(exportNames(projectDir)).toEqual(Array.from({ length: 10 }, (_, i) => treeId(i + 4)));
    expect(idsOf(first.removed)).toEqual([0, 1, 2, 3].map(treeId));
    expect(first.warnings).toEqual([]);

    // A fresh set, the protected snapshot and reference among the oldest.
    const second = makeTempDir('riron-project-');
    for (let i = 0; i < 14; i++) makeExport(second, treeId(i), BASE + i * 1000);
    await recordExportState(second, { latestSnapshot: treeId(0), latestReference: treeId(1) });
    await applyExportRetention(second, quiet());
    expect(exportNames(second)).toEqual([0, 1, ...Array.from({ length: 8 }, (_, i) => i + 6)].map(treeId));
  });

  it('2. by size (injected sizes, 100 units): 40, 40, 40, 10 newest first keeps only the newest two; strict recency', async () => {
    const projectDir = makeTempDir('riron-project-');
    const sizes: Record<string, number> = { [treeId(4)]: 40, [treeId(3)]: 40, [treeId(2)]: 40, [treeId(1)]: 10 };
    for (const [id] of Object.entries(sizes)) makeExport(projectDir, id, BASE + parseInt(id, 16) * 1000);
    const result = await applyExportRetention(projectDir, {
      ...quiet(),
      maxBytes: 100,
      exportSize: async (dir) => sizes[dir.slice(-40)] ?? 0,
    });
    expect(exportNames(projectDir)).toEqual([treeId(3), treeId(4)]);
    expect(idsOf(result.removed)).toEqual([treeId(1), treeId(2)]); // the 10-unit one after the gap goes too
  });

  it('3. protected exports over the size cap are kept and every other export is deleted', async () => {
    const projectDir = makeTempDir('riron-project-');
    const sizes: Record<string, number> = { [treeId(1)]: 60, [treeId(2)]: 60, [treeId(3)]: 5, [treeId(4)]: 5 };
    for (const id of Object.keys(sizes)) makeExport(projectDir, id, BASE + parseInt(id, 16) * 1000);
    await recordExportState(projectDir, { latestSnapshot: treeId(1), latestReference: treeId(2) });
    await applyExportRetention(projectDir, { ...quiet(), maxBytes: 100, exportSize: async (dir) => sizes[dir.slice(-40)] ?? 0 });
    expect(exportNames(projectDir)).toEqual([treeId(1), treeId(2)]);

    const byCount = makeTempDir('riron-project-');
    for (let i = 1; i <= 4; i++) makeExport(byCount, treeId(i), BASE + i * 1000);
    await recordExportState(byCount, { latestSnapshot: treeId(1), latestReference: treeId(2) });
    await applyExportRetention(byCount, quiet({ keepExports: 1 }));
    expect(exportNames(byCount)).toEqual([treeId(1), treeId(2)]);
  });

  it('5. disk floor: 4 GB free keeps only protected and leased exports, with a warning; 6 GB applies the normal rule', async () => {
    const make = async () => {
      const projectDir = makeTempDir('riron-project-');
      for (let i = 1; i <= 6; i++) makeExport(projectDir, treeId(i), BASE + i * 1000);
      await recordExportState(projectDir, { latestSnapshot: treeId(5), latestReference: treeId(2) });
      return projectDir;
    };

    const low = await make();
    const lease = await acquireExport(low, treeId(1)); // the oldest, leased
    const lowResult = await applyExportRetention(low, quiet({ freeSpaceBytes: async () => 4 * GB }));
    expect(exportNames(low)).toEqual([treeId(1), treeId(2), treeId(5)]);
    expect(lowResult.warnings).toEqual([
      'low disk space (4 GB free): kept only the exports in use and the newest snapshot and reference for this project',
    ]);
    await releaseExport(lease);

    const fine = await make();
    const fineResult = await applyExportRetention(fine, quiet({ freeSpaceBytes: async () => 6 * GB }));
    expect(exportNames(fine)).toHaveLength(6);
    expect(fineResult).toEqual({ removed: [], warnings: [] });
  });

  it('5b. low disk with nothing to remove says so and never claims a removal', async () => {
    const projectDir = makeTempDir('riron-project-');
    makeExport(projectDir, treeId(1), BASE);
    await recordExportState(projectDir, { latestSnapshot: treeId(1) });
    const result = await applyExportRetention(projectDir, quiet({ freeSpaceBytes: async () => 2 * GB }));
    expect(result.removed).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('low disk space (2 GB free): no exports could be removed');
    expect(result.warnings[0]).not.toContain('kept only');
  });

  it('7. only complete export folders are touched', async () => {
    const projectDir = makeTempDir('riron-project-');
    makeExport(projectDir, treeId(1), BASE);
    makeExport(projectDir, 'f'.repeat(64), BASE - 1000); // a SHA-256 tree id counts as an export
    // Everything below must survive.
    mkdirSync(join(projectDir, 'objects'));
    writeFileSync(join(projectDir, 'objects', 'pack'), 'x');
    mkdirSync(join(projectDir, 'objects.leases'));
    writeFileSync(join(projectDir, 'objects.created'), 'x');
    writeFileSync(join(projectDir, 'objects.lastUsed'), 'x');
    mkdirSync(join(projectDir, '.objects-abc'));
    mkdirSync(join(projectDir, 'objects.trash-abc'));
    writeFileSync(join(projectDir, 'notes.txt'), 'unrelated');
    mkdirSync(join(projectDir, 'not-an-export'));
    writeFileSync(join(projectDir, 'a'.repeat(40)), 'a file with an export-like name');
    const incomplete = makeExport(projectDir, treeId(2), BASE - 5000);
    writeFileSync(join(incomplete, '.riron-incomplete'), 'x');
    await recordExportState(projectDir, { latestReference: treeId(9) });
    const survivors = ['objects/pack', 'objects.created', 'objects.lastUsed', '.objects-abc', 'objects.trash-abc', 'notes.txt', 'not-an-export', 'a'.repeat(40), `${treeId(2)}/.riron-incomplete`];

    const result = await applyExportRetention(projectDir, quiet({ keepExports: 0 }));

    expect(idsOf(result.removed)).toEqual([treeId(1), 'f'.repeat(64).slice(-40)].sort());
    for (const path of survivors) expect(existsSync(join(projectDir, path))).toBe(true);
    expect(existsSync(join(projectDir, EXPORT_STATE_FILE))).toBe(true);
    expect(existsSync(join(projectDir, EXPORT_LEASES_DIR))).toBe(false); // none was ever made here
    expect(existsSync(join(projectDir, EXPORT_PURGE_MARKER))).toBe(false);
  });

  it('8. leftovers: exports.trash-* and a stale exports.purge are removed; a fresh marker stays', async () => {
    const projectDir = makeTempDir('riron-project-');
    mkdirSync(join(projectDir, `${EXPORT_TRASH_PREFIX}abc`));
    writeFileSync(join(projectDir, `${EXPORT_TRASH_PREFIX}abc`, 'file'), 'x');
    const marker = join(projectDir, EXPORT_PURGE_MARKER);
    writeFileSync(marker, 'x');
    const old = new Date(Date.now() - 11 * MINUTE);
    utimesSync(marker, old, old);

    await cleanupIncompleteExports(projectDir);
    expect(existsSync(join(projectDir, `${EXPORT_TRASH_PREFIX}abc`))).toBe(false);
    expect(existsSync(marker)).toBe(false);

    writeFileSync(marker, 'x'); // fresh: a running retention's
    expect(await cleanupExportLeftovers(projectDir)).toEqual([]);
    expect(existsSync(marker)).toBe(true);
  });
});

describe('export retention: leases', () => {
  it('4. a leased export older than the cut is kept; a lease with a dead pid does not protect and is removed', async () => {
    const projectDir = makeTempDir('riron-project-');
    for (let i = 1; i <= 5; i++) makeExport(projectDir, treeId(i), BASE + i * 1000);
    const lease = await acquireExport(projectDir, treeId(1)); // the oldest
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    writeFileSync(join(projectDir, EXPORT_LEASES_DIR, `${treeId(2)}.${dead}-abcdef`), 'x');

    const result = await applyExportRetention(projectDir, quiet({ keepExports: 2 }));

    // Leased 1, then the newest unleased: 5. The dead lease on 2 protects nothing.
    expect(exportNames(projectDir)).toEqual([treeId(1), treeId(5)]);
    expect(idsOf(result.removed)).toEqual([2, 3, 4].map(treeId));
    expect(existsSync(join(projectDir, EXPORT_LEASES_DIR, `${treeId(2)}.${dead}-abcdef`))).toBe(false);
    expect(existsSync(lease.leasePath)).toBe(true);
    await releaseExport(lease);
  });

  it('4. a retention run while a fresh exports.purge exists is skipped; a stale one is taken over', async () => {
    const projectDir = makeTempDir('riron-project-');
    for (let i = 1; i <= 4; i++) makeExport(projectDir, treeId(i), BASE + i * 1000);
    const marker = join(projectDir, EXPORT_PURGE_MARKER);
    writeFileSync(marker, 'another run');

    expect(await applyExportRetention(projectDir, quiet({ keepExports: 1 }))).toEqual({ removed: [], warnings: [] });
    expect(exportNames(projectDir)).toHaveLength(4);
    expect(readFileSync(marker, 'utf8')).toBe('another run'); // not removed by the skipped run

    const old = new Date(Date.now() - 11 * MINUTE);
    utimesSync(marker, old, old);
    const result = await applyExportRetention(projectDir, quiet({ keepExports: 1 }));
    expect(exportNames(projectDir)).toEqual([treeId(4)]);
    expect(result.removed).toHaveLength(3);
    expect(existsSync(marker)).toBe(false);
  });

  it('4. a user that leases, then checks, never loses its export (retention runs in parallel, many iterations)', async () => {
    const projectDir = makeTempDir('riron-project-');
    const x = treeId(7);
    const other = treeId(8);
    const create = async (dir: string): Promise<void> => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.riron-incomplete'), 'x');
      await sleepMs(1);
      writeFileSync(join(dir, 'a.txt'), 'a');
      writeFileSync(join(dir, 'b.txt'), 'b');
      await sleepMs(1);
      rmSync(join(dir, '.riron-incomplete'));
    };
    const iterations = 80;
    let done = false;
    let removedX = 0;
    let retentionRuns = 0;

    const retention = (async () => {
      while (!done) {
        makeExport(projectDir, other, BASE); // an unleased one to keep retention busy
        const result = await applyExportRetention(projectDir, quiet({ keepExports: 0 }));
        removedX += idsOf(result.removed).filter((id) => id === x).length;
        retentionRuns += 1;
        await sleepMs(1);
      }
    })();
    const user = (async () => {
      const copies = makeTempDir('riron-copies-');
      try {
        for (let i = 0; i < iterations; i++) {
          const lease = await useExport(projectDir, x, create, { pollMs: 2 });
          try {
            await sleepMs(i % 3); // a "run" that clones from the export
            await cp(lease.exportDir, join(copies, String(i)), { recursive: true });
            expect(await readFile(join(copies, String(i), 'a.txt'), 'utf8')).toBe('a');
            expect(await readFile(join(copies, String(i), 'b.txt'), 'utf8')).toBe('b');
            expect(existsSync(lease.exportDir)).toBe(true);
          } finally {
            await releaseExport(lease);
          }
          await sleepMs(3); // unleased for a moment, so retention can really remove it
        }
      } finally {
        done = true;
      }
    })();
    await Promise.all([user, retention]);

    expect(retentionRuns).toBeGreaterThan(5);
    expect(removedX).toBeGreaterThan(0); // retention did remove the export between leases, so the race was real
    expect(readdirSync(join(projectDir, EXPORT_LEASES_DIR))).toEqual([]);
  });
});

describe('export retention: 4b. deterministic interleavings (pause hooks in retention)', () => {
  const setup = (): { projectDir: string; x: string; y: string; z: string } => {
    const projectDir = makeTempDir('riron-project-');
    const [x, y, z] = [treeId(1), treeId(2), treeId(3)] as [string, string, string];
    makeExport(projectDir, x, BASE, 'old x');
    makeExport(projectDir, y, BASE + 5000, 'y');
    makeExport(projectDir, z, BASE - 5000, 'z');
    return { projectDir, x, y, z };
  };
  const createX = async (dir: string): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'file.txt'), 'new x');
  };

  it('case A: the user arrives after the listing found no lease: it waits, then re-creates the export', async () => {
    const { projectDir, x, y } = setup();
    const reached = deferred<readonly string[]>();
    const release = deferred();
    const retention = applyExportRetention(projectDir, {
      ...quiet({ keepExports: 1 }),
      hooks: {
        afterListing: async (leased) => {
          reached.resolve(leased);
          await release.promise;
        },
      },
    });
    expect(await reached.promise).toEqual([]); // no lease on x in the listing
    expect(existsSync(join(projectDir, EXPORT_PURGE_MARKER))).toBe(true);

    let resolved = false;
    const user = useExport(projectDir, x, createX, { pollMs: 10 }).then((lease) => {
      resolved = true;
      return lease;
    });
    // While retention is paused the user keeps backing off. Poll: never resolved, x untouched.
    for (let i = 0; i < 12; i++) {
      await sleepMs(25);
      expect(resolved).toBe(false);
      expectLeaseImpliesExport(projectDir, x);
      expect(existsSync(join(projectDir, x, 'file.txt'))).toBe(true);
      expect(readFileSync(join(projectDir, x, 'file.txt'), 'utf8')).toBe('old x');
    }

    release.resolve();
    const result = await retention;
    const lease = await user;
    expect(idsOf(result.removed)).toContain(x);
    expect(exportNames(projectDir)).toEqual([x, y].sort());
    expect(lease.created).toBe(true); // x was gone, so the user created it again
    expect(readFileSync(join(lease.exportDir, 'file.txt'), 'utf8')).toBe('new x');
    expectLeaseImpliesExport(projectDir, x);
    expect(readdirSync(projectDir).filter((name) => name.startsWith(EXPORT_TRASH_PREFIX))).toEqual([]);
    await releaseExport(lease);
  });

  it('case B: the user leased first: the listing includes the lease, and the export stays intact', async () => {
    const { projectDir, x, y, z } = setup();
    const held = await useExport(projectDir, x, createX);
    expect(held.created).toBe(false);
    const reached = deferred<readonly string[]>();
    const release = deferred();
    const retention = applyExportRetention(projectDir, {
      ...quiet({ keepExports: 2 }),
      hooks: {
        afterListing: async (leased) => {
          reached.resolve(leased);
          await release.promise;
        },
      },
    });
    expect(await reached.promise).toEqual([x]);
    for (let i = 0; i < 4; i++) {
      await sleepMs(10);
      expectLeaseImpliesExport(projectDir, x);
      expect(readFileSync(join(projectDir, x, 'file.txt'), 'utf8')).toBe('old x');
    }
    release.resolve();
    const result = await retention;

    expect(idsOf(result.removed)).toEqual([z]); // x (older than y, and over the cut) is kept: it is leased
    expect(exportNames(projectDir)).toEqual([x, y].sort());
    expectLeaseImpliesExport(projectDir, x);
    expect(readFileSync(join(held.exportDir, 'file.txt'), 'utf8')).toBe('old x');
    await releaseExport(held);
  });

  it('case C: the marker exists before the user leases: the user releases and waits; retention deletes; the user re-creates', async () => {
    const { projectDir, x } = setup();
    const reached = deferred();
    const release = deferred();
    const retention = applyExportRetention(projectDir, {
      ...quiet({ keepExports: 1 }),
      hooks: {
        afterMarker: async () => {
          reached.resolve();
          await release.promise;
        },
      },
    });
    await reached.promise; // marker created, leases not yet listed

    const backedOff = deferred();
    const resume = deferred();
    let resolved = false;
    const user = useExport(projectDir, x, createX, {
      sleep: async () => {
        backedOff.resolve(); // the user made its lease, saw the marker and removed the lease
        await resume.promise;
      },
    }).then((lease) => {
      resolved = true;
      return lease;
    });
    await backedOff.promise;
    expect(leaseFilesFor(projectDir, x)).toEqual([]); // released, so retention's listing will not see it
    expect(resolved).toBe(false);

    release.resolve();
    const result = await retention; // lists no live lease, deletes x, removes the marker
    expect(idsOf(result.removed)).toContain(x);
    expect(existsSync(join(projectDir, x))).toBe(false);
    expect(existsSync(join(projectDir, EXPORT_PURGE_MARKER))).toBe(false);
    expect(resolved).toBe(false);

    resume.resolve(); // the user retries now
    const lease = await user;
    expect(lease.created).toBe(true);
    expect(readFileSync(join(lease.exportDir, 'file.txt'), 'utf8')).toBe('new x');
    expectLeaseImpliesExport(projectDir, x);
    await releaseExport(lease);
  });

  it('a wait for a running retention ends in the clear error (paused retention, short wait)', async () => {
    const { projectDir, x } = setup();
    const reached = deferred();
    const release = deferred();
    const retention = applyExportRetention(projectDir, {
      ...quiet({ keepExports: 1 }),
      hooks: {
        afterMarker: async () => {
          reached.resolve();
          await release.promise;
        },
      },
    });
    await reached.promise;
    await expect(acquireExport(projectDir, x, { waitMs: 120, pollMs: 10 })).rejects.toThrow(ExportBusyError);
    await expect(acquireExport(projectDir, x, { waitMs: 50, pollMs: 10 })).rejects.toThrow(
      'Riron is clearing old exports for this project (waited 0 s); try again',
    );
    expect(leaseFilesFor(projectDir, x)).toEqual([]); // the failed attempts left no lease behind
    release.resolve();
    await retention;
  });

  it('a 30 s wait ends in the clear error (injected clock, no real waiting)', async () => {
    const projectDir = makeTempDir('riron-project-');
    writeFileSync(join(projectDir, EXPORT_PURGE_MARKER), 'x');
    let clock = Date.now();
    const error = await acquireExport(projectDir, treeId(1), {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExportBusyError);
    expect((error as Error).message).toBe('Riron is clearing old exports for this project (waited 30 s); try again');
    expect(readdirSync(join(projectDir, EXPORT_LEASES_DIR))).toEqual([]);
  });

  it('a stale marker (killed engine) is removed and the user proceeds', async () => {
    const projectDir = makeTempDir('riron-project-');
    const marker = join(projectDir, EXPORT_PURGE_MARKER);
    writeFileSync(marker, 'x');
    const old = new Date(Date.now() - 11 * MINUTE);
    utimesSync(marker, old, old);
    const lease = await acquireExport(projectDir, treeId(1), { waitMs: 100 });
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(lease.leasePath)).toBe(true);
    await releaseExport(lease);
  });
});

describe('export retention: last use and the state file', () => {
  it('6. reusing an export updates its folder mtime and changes nothing inside it', async () => {
    const projectDir = makeTempDir('riron-project-');
    const id = treeId(1);
    const dir = makeExport(projectDir, id, BASE);
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'deep.txt'), 'deep');
    utimesSync(join(dir, 'file.txt'), new Date(BASE), new Date(BASE));
    utimesSync(join(dir, 'sub', 'deep.txt'), new Date(BASE), new Date(BASE));
    utimesSync(join(dir, 'sub'), new Date(BASE), new Date(BASE));
    utimesSync(dir, new Date(BASE), new Date(BASE));
    const before = listDirFull(dir);

    const lease = await useExport(projectDir, id, async () => {
      throw new Error('the export exists; it must not be created again');
    });
    expect(lease.created).toBe(false);
    await releaseExport(lease);

    const after = listDirFull(dir);
    const inside = (entries: typeof before) => entries.filter((entry) => entry.path !== '.');
    expect(inside(after)).toEqual(inside(before)); // every file and folder inside: same type, mode, size, mtime, contents
    const [top] = after;
    expect(top?.path).toBe('.');
    expect(top?.mtimeNs).not.toBe(before[0]?.mtimeNs);
    expect(Number(top?.mtimeNs) / 1e6).toBeGreaterThan(Date.now() - 60_000);
  });

  it('creating an export through useExport sets its last-use time and leaves no lease after release', async () => {
    const projectDir = makeTempDir('riron-project-');
    const lease = await useExport(projectDir, treeId(1), async (dir) => {
      mkdirSync(dir);
      writeFileSync(join(dir, 'a'), 'a');
      utimesSync(dir, new Date(BASE), new Date(BASE));
    });
    expect(lease.created).toBe(true);
    expect(readdirSync(join(projectDir, EXPORT_LEASES_DIR))).toHaveLength(1);
    await releaseExport(lease);
    expect(readdirSync(join(projectDir, EXPORT_LEASES_DIR))).toEqual([]);
    expect(Date.now() - Number(listDirFull(lease.exportDir)[0]?.mtimeNs) / 1e6).toBeLessThan(60_000);

    // A failing creation releases its lease and propagates the error.
    await expect(useExport(projectDir, treeId(2), async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(readdirSync(join(projectDir, EXPORT_LEASES_DIR))).toEqual([]);
  });

  it('exports.state.json is written atomically, keeps the other field, and a damaged file protects nothing', async () => {
    const projectDir = makeTempDir('riron-project-');
    await recordExportState(projectDir, { latestSnapshot: treeId(1) });
    await recordExportState(projectDir, { latestReference: treeId(2) });
    await recordExportState(projectDir, { latestSnapshot: treeId(3) });
    expect(await readExportState(projectDir)).toEqual({ latestSnapshot: treeId(3), latestReference: treeId(2) });
    expect(readdirSync(projectDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    writeFileSync(join(projectDir, EXPORT_STATE_FILE), '{not json');
    expect(await readExportState(projectDir)).toEqual({});
  });
});

describe('Revision 1: lease heartbeat', () => {
  it('a lease kept alive by the heartbeat is still live two hours later, and its export is kept; one without a heartbeat is not', async () => {
    expect(LEASE_HEARTBEAT_MS).toBeLessThanOrEqual(LEASE_MAX_AGE_MS / 4);
    const projectDir = makeTempDir('riron-project-');
    const [kept, plain] = [treeId(1), treeId(2)] as [string, string];
    makeExport(projectDir, kept, BASE);
    makeExport(projectDir, plain, BASE + 1000);
    const heartbeatLease = await acquireExport(projectDir, kept);
    const plainLease = await acquireExport(projectDir, plain);
    const later = Date.now() + 2 * 60 * MINUTE;
    const beat = deferred();
    const before = activeLeaseHeartbeats();
    const heartbeat = startLeaseHeartbeat([heartbeatLease.leasePath], { intervalMs: 5, now: () => later - MINUTE, onBeat: () => beat.resolve() });
    expect(activeLeaseHeartbeats()).toBe(before + 1);
    await beat.promise;
    heartbeat.stop();

    const result = await applyExportRetention(projectDir, quiet({ keepExports: 0, now: later }));

    expect(exportNames(projectDir)).toEqual([kept]); // the heartbeat lease protects; the plain 2-hour-old lease does not
    expect(idsOf(result.removed)).toEqual([plain]);
    expect(existsSync(plainLease.leasePath)).toBe(false); // an old lease is removed by the listing
    await releaseExport(heartbeatLease);
  });

  it('stopping the heartbeat stops the refreshes; stop is safe twice', async () => {
    const projectDir = makeTempDir('riron-project-');
    const lease = await acquireExport(projectDir, treeId(1));
    const old = new Date(BASE);
    utimesSync(lease.leasePath, old, old);
    const before = activeLeaseHeartbeats();
    const beats: string[] = [];
    const heartbeat = startLeaseHeartbeat([lease.leasePath], { intervalMs: 5, onBeat: (path) => beats.push(path) });
    await sleepMs(60);
    expect(beats.length).toBeGreaterThan(1);
    expect(statSync(lease.leasePath).mtimeMs).toBeGreaterThan(BASE);

    heartbeat.stop();
    heartbeat.stop();
    expect(activeLeaseHeartbeats()).toBe(before);
    await sleepMs(30); // a refresh already in flight when stop() was called may still land
    utimesSync(lease.leasePath, old, old);
    const count = beats.length;
    await sleepMs(60);
    expect(beats).toHaveLength(count);
    expect(statSync(lease.leasePath).mtimeMs).toBe(BASE);
    await releaseExport(lease);
  });

  it('a lease file that is gone is logged once and never throws; another lease keeps being refreshed', async () => {
    const projectDir = makeTempDir('riron-project-');
    const lease = await acquireExport(projectDir, treeId(1));
    const missing = join(projectDir, EXPORT_LEASES_DIR, `${treeId(2)}.${process.pid}-gone`);
    const messages: string[] = [];
    const beats: string[] = [];
    const heartbeat = startLeaseHeartbeat([missing], { intervalMs: 5, log: (m) => messages.push(m), onBeat: (p) => beats.push(p) });
    heartbeat.add(lease.leasePath);
    await sleepMs(80);
    heartbeat.stop();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(missing);
    expect(beats.length).toBeGreaterThan(1);
    expect(new Set(beats)).toEqual(new Set([lease.leasePath]));
    await releaseExport(lease);
  });
});

describe('Revision 1: cleanupIncompleteExports respects leases', () => {
  const incomplete = (projectDir: string, id: string): string => {
    const dir = join(projectDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.riron-incomplete'), 'x');
    return dir;
  };

  it('an incomplete export with a live lease is kept; with a dead-pid lease, an old lease or no lease it is removed', async () => {
    const projectDir = makeTempDir('riron-project-');
    const [live, dead, old, none] = [treeId(1), treeId(2), treeId(3), treeId(4)].map((id) => incomplete(projectDir, id)) as [string, string, string, string];
    const lease = await acquireExport(projectDir, treeId(1));
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid as number;
    writeFileSync(join(projectDir, EXPORT_LEASES_DIR, `${treeId(2)}.${deadPid}-abcdef`), 'x');
    const oldLease = join(projectDir, EXPORT_LEASES_DIR, `${treeId(3)}.${process.pid}-oldold`);
    writeFileSync(oldLease, 'x');
    const longAgo = new Date(Date.now() - 2 * 60 * MINUTE);
    utimesSync(oldLease, longAgo, longAgo);

    const removed = await cleanupIncompleteExports(projectDir);

    expect(removed).toEqual([dead, old, none].sort());
    expect(existsSync(live)).toBe(true);
    await releaseExport(lease);
    expect(await cleanupIncompleteExports(projectDir)).toEqual([live]); // the build is over (lease released): now it is leftover
  });

  it('a slow export being built under useExport survives a cleanup running in parallel, and ends complete and correct', async () => {
    const projectDir = makeTempDir('riron-project-');
    const id = treeId(5);
    let building = true;
    const cleaner = (async () => {
      let runs = 0;
      while (building) {
        await cleanupIncompleteExports(projectDir);
        runs += 1;
        await sleepMs(5);
      }
      return runs;
    })();
    const lease = await useExport(projectDir, id, async (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.riron-incomplete'), 'x');
      await sleepMs(120); // slow export (injected delay): the cleanup runs many times meanwhile
      writeFileSync(join(dir, 'a.txt'), 'a');
      await sleepMs(60);
      writeFileSync(join(dir, 'b.txt'), 'b');
      rmSync(join(dir, '.riron-incomplete'));
    });
    building = false;
    expect(await cleaner).toBeGreaterThan(5);

    expect(lease.created).toBe(true);
    expect(readdirSync(lease.exportDir).sort()).toEqual(['a.txt', 'b.txt']);
    expect(readFileSync(join(lease.exportDir, 'a.txt'), 'utf8')).toBe('a');
    await releaseExport(lease);
  });
});

describe('Revision 2: exports are built aside and renamed', () => {
  /** Records every look at the final folder; each one must be complete (marker gone, every file there). */
  function watchFinalFolder(dir: string, files: string[]) {
    const seen = { looks: 0, bad: [] as string[] };
    const timer = setInterval(() => {
      if (!existsSync(dir)) return;
      seen.looks += 1;
      const names = readdirSync(dir);
      if (names.includes('.riron-incomplete') || files.some((file) => !names.includes(file))) seen.bad.push(names.join(','));
    }, 1);
    return { seen, stop: () => clearInterval(timer) };
  }

  it('two parallel useExport calls with a slow create both get the same complete export; the final folder is never partial', async () => {
    const projectDir = makeTempDir('riron-project-');
    const id = treeId(9);
    const temps: string[] = [];
    const slowCreate = async (dir: string): Promise<void> => {
      temps.push(dir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.riron-incomplete'), 'x');
      writeFileSync(join(dir, 'a.txt'), 'a');
      await sleepMs(150);
      writeFileSync(join(dir, 'b.txt'), 'b');
      rmSync(join(dir, '.riron-incomplete'));
    };
    const observer = watchFinalFolder(join(projectDir, id), ['a.txt', 'b.txt']);
    const [one, two] = await Promise.all([useExport(projectDir, id, slowCreate), useExport(projectDir, id, slowCreate)]);
    await sleepMs(10);
    observer.stop();

    expect(temps).toHaveLength(2); // both built aside...
    expect([one.created, two.created].sort()).toEqual([false, true]); // ...exactly one was renamed into place
    expect(one.exportDir).toBe(two.exportDir);
    expect(readdirSync(one.exportDir).sort()).toEqual(['a.txt', 'b.txt']);
    expect(readFileSync(join(one.exportDir, 'b.txt'), 'utf8')).toBe('b');
    expect(readdirSync(projectDir).filter((name) => name.startsWith(EXPORT_TMP_PREFIX))).toEqual([]); // the other temp folder is deleted
    expect(observer.seen.looks).toBeGreaterThan(0);
    expect(observer.seen.bad).toEqual([]);
    await releaseExport(one);
    await releaseExport(two);
  });

  it('two parallel exportReference calls of one revision both return the same complete export', async () => {
    const repo = createRepo();
    for (let i = 0; i < 30; i++) writeRepoFile(repo, `src/f${i}.txt`, `file ${i}\n`);
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    const finalDir = join(home, 'snapshots', projectFolderName(repo), tree);
    const files = Array.from({ length: 30 }, (_, i) => `f${i}.txt`);
    const observer = watchFinalFolder(join(finalDir, 'src'), files);
    const whole = watchFinalFolder(finalDir, ['src']);
    const beforeBuild = () => sleepMs(150);

    const [one, two] = await Promise.all([
      exportReference(repo, 'HEAD', home, { beforeBuild }),
      exportReference(repo, 'HEAD', home, { beforeBuild }),
    ]);
    observer.stop();
    whole.stop();

    expect(one.exportDir).toBe(finalDir);
    expect(two.exportDir).toBe(finalDir);
    expect(readdirSync(join(finalDir, 'src')).sort()).toEqual([...files].sort());
    expect(existsSync(join(finalDir, '.riron-incomplete'))).toBe(false);
    expect(readdirSync(join(home, 'snapshots', projectFolderName(repo))).filter((name) => name.startsWith(EXPORT_TMP_PREFIX))).toEqual([]);
    expect(whole.seen.looks).toBeGreaterThan(0);
    expect(whole.seen.bad).toEqual([]);
    expect(observer.seen.bad).toEqual([]);
  });

  it('a leftover final folder with .riron-incomplete and no live lease is rebuilt, not used', async () => {
    const projectDir = makeTempDir('riron-project-');
    const id = treeId(3);
    const leftover = join(projectDir, id);
    mkdirSync(leftover);
    writeFileSync(join(leftover, '.riron-incomplete'), 'x');
    writeFileSync(join(leftover, 'partial.txt'), 'half');

    const lease = await useExport(projectDir, id, async (dir) => {
      mkdirSync(dir);
      writeFileSync(join(dir, 'a.txt'), 'a');
    });

    expect(lease.created).toBe(true);
    expect(readdirSync(lease.exportDir)).toEqual(['a.txt']);
    await releaseExport(lease);
  });

  it('a leftover held by another live lease is never used: the user waits, then fails clearly; once the lease is gone it is rebuilt', async () => {
    const projectDir = makeTempDir('riron-project-');
    const id = treeId(4);
    const leftover = join(projectDir, id);
    mkdirSync(leftover);
    writeFileSync(join(leftover, '.riron-incomplete'), 'x');
    mkdirSync(join(projectDir, EXPORT_LEASES_DIR));
    const other = join(projectDir, EXPORT_LEASES_DIR, `${id}.${process.pid}-${'0'.repeat(12)}`); // sorts before any new lease
    writeFileSync(other, 'x');
    let built = 0;
    const create = async (dir: string): Promise<void> => {
      built += 1;
      mkdirSync(dir);
      writeFileSync(join(dir, 'a.txt'), 'a');
    };

    await expect(useExport(projectDir, id, create, { waitMs: 120, pollMs: 10 })).rejects.toThrow(ExportBuildingError);
    expect(built).toBe(0);
    expect(existsSync(join(leftover, '.riron-incomplete'))).toBe(true); // untouched
    expect(readdirSync(join(projectDir, EXPORT_LEASES_DIR))).toEqual([`${id}.${process.pid}-${'0'.repeat(12)}`]); // our lease was released

    rmSync(other);
    const lease = await useExport(projectDir, id, create);
    expect(lease.created).toBe(true);
    expect(readdirSync(lease.exportDir)).toEqual(['a.txt']);
    await releaseExport(lease);
  });

  it('cleanupIncompleteExports removes a .export-tmp-* older than 1 hour without a live lease; a fresh one or one with a live lease stays', async () => {
    const projectDir = makeTempDir('riron-project-');
    const [stale, fresh, leased] = [treeId(1), treeId(2), treeId(3)];
    const dirs = [stale, fresh, leased].map((id) => {
      const dir = join(projectDir, `${EXPORT_TMP_PREFIX}${id}-abc123`);
      mkdirSync(dir);
      writeFileSync(join(dir, '.riron-incomplete'), 'x');
      return dir;
    });
    const old = new Date(Date.now() - 2 * 60 * MINUTE);
    for (const dir of [dirs[0] as string, dirs[2] as string]) utimesSync(dir, old, old);
    const lease = await acquireExport(projectDir, leased);

    const removed = await cleanupIncompleteExports(projectDir);

    expect(removed).toEqual([]); // temp folders are not "incomplete exports" in the returned list
    expect(existsSync(dirs[0] as string)).toBe(false);
    expect(existsSync(dirs[1] as string)).toBe(true); // fresh: possibly being built right now
    expect(existsSync(dirs[2] as string)).toBe(true); // old, but a live lease holds its tree id
    await releaseExport(lease);
    await cleanupIncompleteExports(projectDir);
    expect(existsSync(dirs[2] as string)).toBe(false);
    expect(existsSync(dirs[1] as string)).toBe(true);
  });

  it('retention never counts or deletes .export-tmp-* folders', async () => {
    const projectDir = makeTempDir('riron-project-');
    const temp = join(projectDir, `${EXPORT_TMP_PREFIX}${treeId(1)}-abc123`);
    mkdirSync(temp);
    makeExport(projectDir, treeId(2), BASE);
    await applyExportRetention(projectDir, quiet({ keepExports: 0 }));
    expect(existsSync(temp)).toBe(true);
    expect(exportNames(projectDir)).toEqual([]);
  });

  it('RIRON_LEASE_HEARTBEAT_MS has a floor of 1,000 ms; invalid values use the default', () => {
    expect(heartbeatIntervalFromEnv('10')).toBe(1000);
    expect(heartbeatIntervalFromEnv('999')).toBe(1000);
    expect(heartbeatIntervalFromEnv('1000')).toBe(1000);
    expect(heartbeatIntervalFromEnv('5000')).toBe(5000);
    for (const bad of [undefined, '', 'x', '0', '-5', '1.5']) expect(heartbeatIntervalFromEnv(bad)).toBeUndefined();
  });
});
