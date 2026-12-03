import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupStaleObjectDirs } from './object-store.js';
import { cleanupStoreLeftovers } from './store.js';
import { INCOMPLETE_MARKER } from './types.js';

/**
 * Removes export folders directly under `rootDir` that still contain `.riron-incomplete`
 * (left behind by interrupted exports). Only real directories are considered: symlinks
 * are never followed or removed. Returns the removed paths, sorted.
 *
 * Also removes what a killed engine leaves next to the exports; those are not part of the
 * returned list: `.objects-*` folders older than an hour (Task 6b's per-capture folders),
 * `objects.trash-*` folders, and an `objects.purge` marker older than 10 minutes.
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

  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue; // false for symlinks, by design
    const dir = join(rootDir, entry.name);
    const marker = await lstat(join(dir, INCOMPLETE_MARKER)).catch(() => null);
    if (marker?.isFile()) {
      await rm(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  return removed.sort();
}
