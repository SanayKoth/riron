import { lstat, readFile, readdir, stat, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { purgeStore, storePaths } from './store.js';
import type { PurgeOutcome } from './store.js';

/**
 * Disk guards for Riron's object stores, run by `disposeSnapshot` after an export:
 * 1. the per-store size and age rule;
 * 2. the global budget across every project store (least recently used go first);
 * 3. the low-disk floor.
 * All three purge through `purgeStore`, so a store with a live lease is never purged.
 * Task 6d reuses the floor and the budget for exports.
 */

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** A store is never smaller-capped than this. */
export const MIN_STORE_CAP_BYTES = 50 * MB;
/** The cap is this many times the captured tree's blob bytes (or the minimum, if larger). */
export const STORE_CAP_TREE_MULTIPLE = 3;
/** Total budget for the object stores of all projects under `<home>/snapshots`. */
export const GLOBAL_STORE_BUDGET_BYTES = 2 * GB;
/** Below this much free space on the Riron home's volume, this project's store is cleared. */
export const LOW_DISK_FLOOR_BYTES = 5 * GB;

export interface StoreGuardOptions {
  /** Clock for the age rule and lease checks (ms since epoch). Default Date.now(). */
  now?: number;
  /** Age after which a store is purged. Default 7 days. */
  maxStoreAgeMs?: number;
  /** The per-store cap in bytes, replacing max(50 MB, 3 x tree bytes). */
  storeCapBytes?: number;
  /** Total budget across all project stores. Default 2 GB. */
  globalBudgetBytes?: number;
  /** Free-space floor. Default 5 GB. */
  lowDiskFloorBytes?: number;
  /** Free bytes on the volume holding `path`. Default: `statfs`. */
  freeSpaceBytes?: (path: string) => Promise<number>;
  /** On-disk size of a store folder. Default: the sum of its file sizes. */
  storeSize?: (storeDir: string) => Promise<number>;
}

export interface StoreGuardResult {
  /** Project folders (object roots) whose store was purged. */
  purged: string[];
  warnings: string[];
}

/** Sum of the sizes of every file under `dir`. Files that vanish while walking count as zero. */
export async function directorySize(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    throw error;
  }
  let total = 0;
  const subdirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) subdirs.push(join(dir, entry.name));
    else files.push(join(dir, entry.name));
  }
  const sizes = await Promise.all(files.map((file) => lstat(file).then((info) => info.size, () => 0)));
  for (const size of sizes) total += size;
  for (const sub of subdirs) total += await directorySize(sub);
  return total;
}

/** Free bytes (`bavail x bsize`) on the volume holding `path`. */
export async function freeSpaceBytes(path: string): Promise<number> {
  const info = await statfs(path);
  return Number(info.bavail) * Number(info.bsize);
}

export const formatGb =(bytes: number): string => String(Number((bytes / GB).toFixed(1)));

/** `lastUsed` as a number for sorting; a store without `objects.lastUsed` counts as oldest. */
async function lastUsedMs(root: string): Promise<number> {
  const info = await stat(storePaths(root).lastUsed).catch(() => null);
  return info === null ? Number.NEGATIVE_INFINITY : info.mtimeMs;
}

async function storeAgeMs(root: string, now: number): Promise<number | null> {
  const file = storePaths(root).created;
  try {
    const stamp = Date.parse((await readFile(file, 'utf8')).trim());
    if (!Number.isNaN(stamp)) return now - stamp;
    return now - (await stat(file)).mtimeMs;
  } catch {
    return null;
  }
}

interface ProjectStore {
  root: string;
  size: number;
  lastUsed: number;
}

/**
 * Runs the three guards for the project folder `root` after an export. Every purge goes through
 * `purgeStore`; a store with a live lease is skipped, and nothing claims a purge that did not happen.
 */
export async function runStoreGuards(input: {
  /** The project's object root (`<home>/snapshots/<project>`). */
  root: string;
  /** Blob bytes of the tree just captured (`Snapshot.treeBytes`). */
  treeBytes: number;
  snapshotsRoot?: string;
  options?: StoreGuardOptions;
}): Promise<StoreGuardResult> {
  const { root, treeBytes, snapshotsRoot, options = {} } = input;
  const now = options.now ?? Date.now();
  const sizeOf = options.storeSize ?? directorySize;
  const result: StoreGuardResult = { purged: [], warnings: [] };
  const purge = async (target: string): Promise<PurgeOutcome> => {
    const outcome = await purgeStore(target, { now });
    if (outcome === 'purged') result.purged.push(target);
    return outcome;
  };

  // 1. Per-store size and age.
  let ownSize = await sizeOf(storePaths(root).store);
  const cap = options.storeCapBytes ?? Math.max(MIN_STORE_CAP_BYTES, STORE_CAP_TREE_MULTIPLE * treeBytes);
  const age = await storeAgeMs(root, now);
  const tooOld = age !== null && age > (options.maxStoreAgeMs ?? 7 * 24 * 60 * 60_000);
  let ownGone = false;
  if (ownSize > cap || tooOld) {
    if ((await purge(root)) === 'purged') {
      ownGone = true;
      ownSize = 0;
    }
  }

  // 2. Global budget: least recently used first, other projects before this one.
  if (snapshotsRoot !== undefined) {
    const budget = options.globalBudgetBytes ?? GLOBAL_STORE_BUDGET_BYTES;
    const ownRoot = resolve(root);
    const others: ProjectStore[] = [];
    let total = ownSize;
    for (const entry of await readdir(snapshotsRoot, { withFileTypes: true }).catch(() => [])) {
      const projectRoot = join(snapshotsRoot, entry.name);
      if (!entry.isDirectory() || resolve(projectRoot) === ownRoot) continue;
      if ((await stat(storePaths(projectRoot).store).catch(() => null)) === null) continue;
      const size = await sizeOf(storePaths(projectRoot).store);
      total += size;
      others.push({ root: projectRoot, size, lastUsed: await lastUsedMs(projectRoot) });
    }
    if (total > budget) {
      others.sort((a, b) => (a.lastUsed === b.lastUsed ? a.root.localeCompare(b.root) : a.lastUsed < b.lastUsed ? -1 : 1));
      for (const store of others) {
        if (total <= budget) break;
        if ((await purge(store.root)) === 'purged') total -= store.size;
      }
      if (total > budget && !ownGone && (await purge(root)) === 'purged') {
        ownGone = true;
        total -= ownSize;
      }
    }
  }

  // 3. Low-disk floor (this project's store only).
  const volume = snapshotsRoot ?? root; // snapshotsRoot is inside the Riron home
  const free = await (options.freeSpaceBytes ?? freeSpaceBytes)(volume);
  if (free < (options.lowDiskFloorBytes ?? LOW_DISK_FLOOR_BYTES)) {
    const prefix = `low disk space (${formatGb(free)} GB free): Riron's object store for this project`;
    const outcome = ownGone ? 'purged' : await purge(root);
    if (outcome === 'purged') ownGone = true;
    if (outcome === 'purged' || outcome === 'absent') {
      result.warnings.push(`${prefix} was cleared; the next snapshot rebuilds it`);
    } else if (outcome === 'in-use') {
      result.warnings.push(`${prefix} is in use and was not cleared`);
    } else {
      result.warnings.push(`${prefix} is being cleared by another Riron process and was not cleared here`);
    }
  }
  return result;
}
