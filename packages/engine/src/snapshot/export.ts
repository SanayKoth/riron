import { mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ExportDestinationError } from '../errors.js';
import { runGit } from '../git/run.js';
import { SecretInSnapshotError, isSecretPath } from './secrets.js';
import { withTempIndex } from './temp-index.js';
import { INCOMPLETE_MARKER } from './types.js';
import type { ExportResult, Snapshot, SnapshotOptions } from './types.js';

/** realpath of the deepest existing ancestor, plus the not-yet-existing remainder. */
async function resolveReal(path: string): Promise<string> {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function assertUsableDestination(dest: string, repoRoot: string): Promise<void> {
  // Exports must never land inside the user's project (or its .git folder).
  if (isInside(await resolveReal(dest), await realpath(repoRoot))) {
    throw new ExportDestinationError(dest, 'destination is inside the repository being snapshotted');
  }
  let info;
  try {
    info = await stat(dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; // will be created
    throw error;
  }
  if (!info.isDirectory()) {
    throw new ExportDestinationError(dest, 'destination exists and is not a directory');
  }
  if ((await readdir(dest)).length > 0) {
    throw new ExportDestinationError(dest, 'destination exists and is not empty');
  }
}

/**
 * Materialises a snapshot into `destDir` (which must not exist or must be empty) as plain
 * files: contents, executable bits and symlinks are preserved; there is no .git folder.
 *
 * A `.riron-incomplete` marker is written first and removed only after success, so an
 * interrupted export can be found and removed by cleanupIncompleteExports. If this function
 * throws, the marker is deliberately left in place for the same reason.
 */
export async function exportSnapshot(
  snapshot: Snapshot,
  destDir: string,
  options: SnapshotOptions = {},
): Promise<ExportResult> {
  const { timeoutMs, tempRoot } = options;
  const dest = resolve(destDir);
  const git = (args: string[], indexFile?: string, input?: string) =>
    runGit(args, {
      cwd: snapshot.repoRoot,
      timeoutMs,
      indexFile,
      input,
      // The tree lives in Riron's per-project store. A reference export has none: it reads the
      // repository's own objects (reads never write or freshen).
      objectDir: snapshot.objectDir,
    });

  await assertUsableDestination(dest, snapshot.repoRoot);

  // A project file named like our marker would be overwritten by it, then deleted with it.
  const clash = await git(['ls-tree', '-z', '--name-only', snapshot.treeId, '--', INCOMPLETE_MARKER]);
  if (clash.stdout !== '') {
    throw new ExportDestinationError(dest, `the snapshot contains a file named ${INCOMPLETE_MARKER}`);
  }

  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, INCOMPLETE_MARKER), `${new Date().toISOString()}\n`, { flag: 'wx' });

  const secretPathsRemoved = await withTempIndex(tempRoot, async (indexFile) => {
    await git(['read-tree', snapshot.treeId], indexFile);
    // A committed .env is in the tree (the reference). Take it out of the index before checkout.
    const secrets = (await git(['ls-files', '-z'], indexFile)).stdout.split('\0').filter((p) => p !== '' && isSecretPath(p));
    if (secrets.length > 0) {
      await git(['update-index', '--force-remove', '-z', '--stdin'], indexFile, `${secrets.join('\0')}\0`);
      const left = (await git(['ls-files', '-z'], indexFile)).stdout.split('\0').filter((p) => p !== '' && isSecretPath(p));
      if (left.length > 0) throw new SecretInSnapshotError(left);
    }
    await git(['checkout-index', '-a', `--prefix=${dest}${sep}`], indexFile);
    return secrets.sort();
  });

  await rm(join(dest, INCOMPLETE_MARKER));
  return { destDir: dest, treeId: snapshot.treeId, fileCount: snapshot.fileCount - secretPathsRemoved.length, secretPathsRemoved };
}
