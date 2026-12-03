import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

export interface ListingEntry {
  /** Relative path, "." for the folder itself. */
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  mode: number;
  size: number;
  /** Modification time in nanoseconds. Atime is deliberately not recorded. */
  mtimeNs: bigint;
  /** Content hash for files (and the link target for symlinks). */
  sha256?: string;
}

/**
 * The full listing of everything under `dir`, the folder itself included: for every file and
 * folder the relative path, type, mode, size and mtime in nanoseconds, plus sha256 for files.
 * Compare two listings with toEqual to prove that nothing was added, removed, changed or even
 * touched. Reading the files does not change their mtime.
 */
export function listDirFull(dir: string): ListingEntry[] {
  const entries: ListingEntry[] = [];
  const visit = (full: string, rel: string): void => {
    const info = lstatSync(full, { bigint: true });
    const entry: ListingEntry = {
      path: rel,
      type: info.isDirectory() ? 'dir' : info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : 'other',
      mode: Number(info.mode),
      size: Number(info.size),
      mtimeNs: info.mtimeNs,
    };
    if (entry.type === 'file') entry.sha256 = createHash('sha256').update(readFileSync(full)).digest('hex');
    if (entry.type === 'symlink') entry.sha256 = createHash('sha256').update(readlinkSync(full)).digest('hex');
    entries.push(entry);
    if (entry.type === 'dir') {
      for (const name of readdirSync(full)) visit(join(full, name), rel === '.' ? name : `${rel}/${name}`);
    }
  };
  visit(dir, '.');
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Paths of every file and symlink under `dir` (relative, sorted), dotfiles and dot folders included. */
export function allFiles(dir: string): string[] {
  return listDirFull(dir)
    .filter((entry) => entry.type !== 'dir')
    .map((entry) => entry.path);
}

/** Sets the mtime of `dir` and everything below it to a fixed time in the past. */
export function backdate(dir: string, when: Date = new Date('2020-01-01T00:00:00Z')): void {
  const visit = (full: string): void => {
    const info = lstatSync(full);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) for (const name of readdirSync(full)) visit(join(full, name));
    utimesSync(full, when, when);
  };
  visit(dir);
}
