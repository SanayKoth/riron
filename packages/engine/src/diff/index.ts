import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SNAPSHOTS_DIR } from '../home/index.js';
import { runDifferential } from '../probe/differential.js';
import type { DifferentialResult } from '../probe/differential.js';
import type { Probe } from '../probe/format.js';
import { resolveReference } from '../reference/index.js';
import type { Recipe } from '../run/recipe.js';
import { captureSnapshot, cleanupIncompleteExports, disposeSnapshot, exportSnapshot } from '../snapshot/index.js';
import type { StoreGuardOptions } from '../snapshot/index.js';
import { projectFolderName } from '../watch/index.js';

export interface DiffProjectOptions {
  home: string;
  projectRoot: string;
  /** The reference revision. Default HEAD. */
  rev?: string;
  recipe: Recipe;
  probes?: Probe[];
  concurrency?: number;
  signal?: AbortSignal;
  /** Overrides for the object store's disk guards (tests inject free space and sizes). */
  storeGuard?: StoreGuardOptions;
}

/**
 * The new version is the current working tree (captured and exported at once); the reference is
 * whatever `resolveReference` says. Then the differential run.
 */
export async function diffProject(options: DiffProjectOptions): Promise<DifferentialResult> {
  const startedAt = performance.now();
  const projectRoot = resolve(options.projectRoot);
  const snapshotsRoot = join(options.home, SNAPSHOTS_DIR);
  const snapshot = await captureSnapshot(projectRoot, {
    objectRoot: (repoRoot) => join(snapshotsRoot, projectFolderName(repoRoot)),
    snapshotsRoot,
  });
  let newExportDir: string;
  let storeWarnings: string[] = [];
  try {
    if (realpathSync(snapshot.repoRoot) !== realpathSync(projectRoot)) {
      throw new Error(`${projectRoot} is inside the repository ${snapshot.repoRoot}; pass the repository root.`);
    }
    const projectDir = join(snapshotsRoot, projectFolderName(snapshot.repoRoot));
    await cleanupIncompleteExports(projectDir);
    newExportDir = join(projectDir, snapshot.treeId);
    if (!existsSync(newExportDir)) await exportSnapshot(snapshot, newExportDir);
  } finally {
    storeWarnings = (await disposeSnapshot(snapshot, options.storeGuard)).warnings;
  }

  const reference = await resolveReference({
    projectRoot: snapshot.repoRoot,
    home: options.home,
    ...(options.rev === undefined ? {} : { rev: options.rev }),
  });
  return runDifferential({
    home: options.home,
    projectRoot: snapshot.repoRoot,
    referenceExportDir: reference.exportDir,
    newExportDir,
    recipe: options.recipe,
    referenceRev: reference.rev,
    referenceTreeId: reference.treeId,
    newTreeId: snapshot.treeId,
    startedAt,
    warnings: [...snapshot.warnings, ...storeWarnings],
    ...(options.probes === undefined ? {} : { probes: options.probes }),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}
