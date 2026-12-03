import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * Riron's object store (`objects/`, `objects.leases`, ...) and Task 6b's `.objects-*` folders land
 * in the OS temp folder when a capture is given neither `objectRoot` nor `tempRoot`. Tests must
 * pass a temp root they delete; this fails the run if one left such a thing behind.
 */
const STORE_NAMES = /^(\.objects-.*|objects|objects\.(leases|created|lastUsed|purge)|objects\.trash-.*)$/;

const storeLeftovers = (): string[] => readdirSync(tmpdir()).filter((name) => STORE_NAMES.test(name));

export default function setup(): () => void {
  const existing = new Set(storeLeftovers()); // not ours: from before this run
  return () => {
    const added = storeLeftovers().filter((name) => !existing.has(name));
    if (added.length > 0) {
      throw new Error(
        `tests left Riron object-store files in ${tmpdir()}: ${added.join(', ')}. ` +
          'Every captureSnapshot needs a temp objectRoot/tempRoot and a disposeSnapshot.',
      );
    }
  };
}
