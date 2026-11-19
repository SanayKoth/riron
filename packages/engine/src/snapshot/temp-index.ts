import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Runs `fn` with the path of a not-yet-existing index file inside a fresh private temp
 * directory (never inside a .git folder). The directory is always removed afterwards,
 * including when `fn` throws.
 */
export async function withTempIndex<T>(
  tempRoot: string | undefined,
  fn: (indexFile: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tempRoot ?? tmpdir(), 'riron-index-'));
  try {
    return await fn(join(dir, 'index'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
