import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Walks up from `start` (after realpath, like git's toplevel) to the folder holding `.git`. No git call. */
export function findRepoRoot(start: string): string | null {
  let current: string;
  try {
    current = realpathSync(resolve(start));
  } catch {
    return null;
  }
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
