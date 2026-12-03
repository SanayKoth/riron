import { lstat, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { EXPORT_LEASES_DIR, EXPORT_TMP_PREFIX, cleanupExportLeftovers, exportLeasePid, exportLeaseTree, exportTmpTree } from './export-retention.js';
import { cleanupStaleObjectDirs } from './object-store.js';
import { cleanupStoreLeftovers, listLiveLeases } from './store.js';
import { INCOMPLETE_MARKER } from './types.js';

/** A `.export-tmp-*` folder older than this, with no live lease on its tree id, is a leftover. */
const STALE_EXPORT_TMP_MS = 60 * 60_000;

/**
 * Removes export folders directly under `rootDir` that still contain `.riron-incomplete`
 * (left behind by interrupted exports). Only real directories are considered: symlinks
 * are never followed or removed. An incomplete export whose tree id has a live lease is being
 * built by another process and is left alone. `.export-tmp-*` folders (exports being built) are
 * removed only when over an hour old with no live lease on their tree id; they are not in the
 * returned list. Returns the removed paths, sorted.
 *
 * Also removes what a killed engine leaves next to the exports; those are not part of the
 * returned list: `.objects-*` folders older than an hour (Task 6b's per-capture folders),
 * `objects.trash-*` folders, an `objects.purge` marker older than 10 minutes, `exports.trash-*`
 * folders and an `exports.purge` marker older than 10 minutes.
 */
export async function cleanupIncompleteExports(rootDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  await cleanupStaleObjectDirs(rootDir);
  await cleanupStoreLeftovers(rootDir);
  await cleanupExportLeftovers(rootDir);

  // An export being built right now has a live lease (every export is built under one): leave it.
  const building = new Set((await listLiveLeases(join(rootDir, EXPORT_LEASES_DIR), Date.now(), exportLeasePid)).map(exportLeaseTree));
  const removed: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith(EXPORT_TMP_PREFIX)) {
      // A folder an export is being built in (it has the marker until the build ends). Only a
      // leftover of a killed engine goes: over an hour old, and no live lease on its tree id.
      const tree = exportTmpTree(entry.name);
      const info = await stat(join(rootDir, entry.name)).catch(() => null);
      if (tree !== undefined && !building.has(tree) && info !== null && Date.now() - info.mtimeMs > STALE_EXPORT_TMP_MS) {
        await rm(join(rootDir, entry.name), { recursive: true, force: true });
      }
      continue;
    }
    if (!entry.isDirectory() || building.has(entry.name)) continue; // not a directory (false for symlinks, by design), or in use
    const dir = join(rootDir, entry.name);
    const marker = await lstat(join(dir, INCOMPLETE_MARKER)).catch(() => null);
    if (marker?.isFile()) {
      await rm(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  return removed.sort();
}
