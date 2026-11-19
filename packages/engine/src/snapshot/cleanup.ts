import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { INCOMPLETE_MARKER } from './types.js';

/**
 * Removes export folders directly under `rootDir` that still contain `.riron-incomplete`
 * (left behind by interrupted exports). Only real directories are considered: symlinks
 * are never followed or removed. Returns the removed paths, sorted.
 */
export async function cleanupIncompleteExports(rootDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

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
