import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runStoreGuards } from './store-guard.js';
import type { StoreGuardOptions } from './store-guard.js';
import { STORE_DIR, acquireStore, releaseLease } from './store.js';
import type { StoreLease } from './store.js';
import type { Snapshot, SnapshotOptions } from './types.js';

/** Prefix of the per-capture object folders of Task 6b. They no longer exist; leftovers are cleaned. */
export const OBJECT_DIR_PREFIX = '.objects-';
/** Object folders older than this are leftovers of a killed engine. */
export const STALE_OBJECT_DIR_MS = 60 * 60_000;

/**
 * Takes a lease on the project's persistent object store (`<objectRoot>/objects`) and makes the
 * store if needed. `objectRoot` is the `objectRoot` option (a folder, or a function of the
 * repository root), then `tempRoot`, then the OS temp folder; never inside the repository.
 * Waits while a purge is running (see `acquireStore`).
 */
export function openObjectStore(repoRoot: string, options: SnapshotOptions): Promise<StoreLease & { root: string }> {
  const chosen = typeof options.objectRoot === 'function' ? options.objectRoot(repoRoot) : options.objectRoot;
  const root = chosen ?? options.tempRoot ?? tmpdir();
  return acquireStore(root, options.storeWaitMs === undefined ? {} : { waitMs: options.storeWaitMs }).then((lease) => ({
    ...lease,
    root,
  }));
}

export interface DisposeResult {
  /** Warnings the caller shows to the user (for example the low-disk notice). */
  warnings: string[];
  /** Object roots whose store was purged during this call. */
  purged: string[];
}

const disposed = new WeakSet<object>();

/**
 * Ends a capture: removes its lease, then applies the store rules (per-store size and age, the
 * global budget, the low-disk floor; see store-guard.ts). Call it in `finally`, right after
 * exporting or after deciding not to export. Safe to call twice, and a no-op for a snapshot
 * without an object store. The store itself stays for the next capture unless a rule purges it.
 * A failure of the housekeeping never throws; it comes back as a warning.
 */
export async function disposeSnapshot(
  snapshot: Partial<Pick<Snapshot, 'objectDir' | 'leasePath' | 'treeBytes' | 'snapshotsRoot'>>,
  options: StoreGuardOptions = {},
): Promise<DisposeResult> {
  const result: DisposeResult = { warnings: [], purged: [] };
  const { objectDir } = snapshot;
  if (objectDir === undefined || basename(objectDir) !== STORE_DIR || disposed.has(snapshot)) return result;
  disposed.add(snapshot);
  await releaseLease(snapshot.leasePath);
  try {
    const guards = await runStoreGuards({
      root: dirname(objectDir),
      treeBytes: snapshot.treeBytes ?? 0,
      ...(snapshot.snapshotsRoot === undefined ? {} : { snapshotsRoot: snapshot.snapshotsRoot }),
      options,
    });
    result.warnings.push(...guards.warnings);
    result.purged.push(...guards.purged);
  } catch (error) {
    result.warnings.push(`object store housekeeping failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}

/**
 * Removes `.objects-*` folders directly under `rootDir` that are older than `maxAgeMs`
 * (default 1 hour): per-capture folders of Task 6b left behind by an engine that was killed
 * mid-capture. Real directories only. Returns the removed paths, sorted.
 */
export async function cleanupStaleObjectDirs(
  rootDir: string,
  options: { now?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? STALE_OBJECT_DIR_MS);
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(OBJECT_DIR_PREFIX)) continue;
    const dir = join(rootDir, entry.name);
    const info = await stat(dir).catch(() => null);
    if (info !== null && info.mtimeMs < cutoff) {
      await rm(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  return removed.sort();
}
