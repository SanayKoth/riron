import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runGit } from '../git/run.js';
import { SNAPSHOTS_DIR } from '../home/index.js';
import { cleanupIncompleteExports, exportSnapshot } from '../snapshot/index.js';
import type { Snapshot } from '../snapshot/index.js';
import { projectFolderName } from '../watch/index.js';

export interface ReferenceExport {
  /** The revision as the caller wrote it (for example `HEAD`). */
  rev: string;
  treeId: string;
  /** `<home>/snapshots/<project>/<treeId>`, a plain-files export, never the project itself. */
  exportDir: string;
}

const GITLINK_MODE = '160000';

/**
 * Exports the tree of `rev` (default HEAD) to `<home>/snapshots/<project>/<treeId>` right away,
 * unless that export exists. Reads through the git CLI; never touches the index or any ref.
 * It runs against the repository's own objects (no object store): `rev-parse`, `ls-tree`,
 * `read-tree` into a temp index and `checkout-index` only read, and reads do not freshen objects
 * (proven by test/snapshot/store.test.ts).
 */
export async function exportReference(projectRoot: string, rev: string = 'HEAD', home: string): Promise<ReferenceExport> {
  if (rev === '' || rev.startsWith('-')) throw new Error(`invalid reference revision: ${JSON.stringify(rev)}`);
  const cwd = resolve(projectRoot);
  const repoRoot = (await runGit(['rev-parse', '--show-toplevel'], { cwd })).stdout.trim();
  const treeId = (await runGit(['rev-parse', '--verify', `${rev}^{tree}`], { cwd: repoRoot })).stdout.trim();
  const listing = (await runGit(['ls-tree', '-r', '-l', '-z', '--full-tree', treeId], { cwd: repoRoot })).stdout;
  let fileCount = 0;
  let treeBytes = 0;
  for (const entry of listing.split('\0')) {
    if (entry === '' || entry.startsWith(`${GITLINK_MODE} `)) continue;
    fileCount += 1;
    treeBytes += Number(entry.slice(0, entry.indexOf('\t')).split(/ +/)[3]) || 0;
  }

  const projectDir = join(resolve(home), SNAPSHOTS_DIR, projectFolderName(repoRoot));
  const exportDir = join(projectDir, treeId);
  await cleanupIncompleteExports(projectDir);
  if (!existsSync(exportDir)) {
    const snapshot: Snapshot = {
      treeId,
      repoRoot,
      capturedAt: new Date().toISOString(),
      repoState: 'none',
      headCommit: null,
      fileCount,
      treeBytes,
      warnings: [],
    };
    await exportSnapshot(snapshot, exportDir);
  }
  return { rev, treeId, exportDir };
}

/**
 * The one place that decides which version is the reference. Task 10's reference policy
 * (starting point, clean and held references) replaces this body; callers stay as they are.
 */
export function resolveReference(options: { projectRoot: string; home: string; rev?: string }): Promise<ReferenceExport> {
  return exportReference(options.projectRoot, options.rev ?? 'HEAD', options.home);
}
