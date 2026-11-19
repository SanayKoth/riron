import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** All files and symlinks under `dir` (relative, "/"-separated, NFC-normalised, sorted). */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const rel = `${prefix}${entry.normalize('NFC')}`;
      if (lstatSync(full).isDirectory()) walk(full, `${rel}/`);
      else out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}
