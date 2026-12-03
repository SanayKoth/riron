import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SNAPSHOTS_DIR } from '../home/index.js';
import { runDifferential } from '../probe/differential.js';
import type { DifferentialResult } from '../probe/differential.js';
import type { Probe } from '../probe/format.js';
import { resolveReference } from '../reference/index.js';
import type { Recipe } from '../run/recipe.js';
import {
  captureSnapshot,
  cleanupIncompleteExports,
  disposeSnapshot,
  exportSnapshot,
  recordExportState,
  releaseExport,
  startLeaseHeartbeat,
  useExport,
} from '../snapshot/index.js';
import type { AcquireExportOptions, ExportLease, ExportRetentionOptions, LeaseHeartbeat, LeaseHeartbeatOptions, StoreGuardOptions } from '../snapshot/index.js';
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
  /** Overrides for export retention (tests inject free space, sizes and limits). */
  exportRetention?: ExportRetentionOptions;
  /** Overrides for waiting on a running export retention. */
  exportLease?: AcquireExportOptions;
  /** Overrides for the lease heartbeat (tests inject a short interval and a clock). */
  leaseHeartbeat?: LeaseHeartbeatOptions;
}

/**
 * The new version is the current working tree (captured and exported at once); the reference is
 * whatever `resolveReference` says. Then the differential run.
 *
 * Both exports are leased for the whole inspection (the runs clone from them), so export
 * retention, which runs when the reference is exported, never removes them.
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
  let newLease: ExportLease | undefined;
  let referenceLease: ExportLease | undefined;
  let heartbeat: LeaseHeartbeat | undefined; // keeps the leases live for as long as the inspection runs
  try {
    try {
      if (realpathSync(snapshot.repoRoot) !== realpathSync(projectRoot)) {
        throw new Error(`${projectRoot} is inside the repository ${snapshot.repoRoot}; pass the repository root.`);
      }
      const projectDir = join(snapshotsRoot, projectFolderName(snapshot.repoRoot));
      await cleanupIncompleteExports(projectDir);
      newLease = await useExport(projectDir, snapshot.treeId, (dest) => exportSnapshot(snapshot, dest), options.exportLease);
      newExportDir = newLease.exportDir;
      heartbeat = startLeaseHeartbeat([newLease.leasePath], options.leaseHeartbeat);
      await recordExportState(projectDir, { latestSnapshot: snapshot.treeId });
    } finally {
      storeWarnings = (await disposeSnapshot(snapshot, options.storeGuard)).warnings;
    }

    const reference = await resolveReference({
      projectRoot: snapshot.repoRoot,
      home: options.home,
      hold: true,
      ...(options.rev === undefined ? {} : { rev: options.rev }),
      ...(options.exportRetention === undefined ? {} : { retention: options.exportRetention }),
      ...(options.exportLease === undefined ? {} : { lease: options.exportLease }),
    });
    referenceLease = reference.lease;
    if (referenceLease !== undefined) heartbeat?.add(referenceLease.leasePath);
    return await runDifferential({
      home: options.home,
      projectRoot: snapshot.repoRoot,
      referenceExportDir: reference.exportDir,
      newExportDir,
      recipe: options.recipe,
      referenceRev: reference.rev,
      referenceTreeId: reference.treeId,
      newTreeId: snapshot.treeId,
      startedAt,
      warnings: [...snapshot.warnings, ...storeWarnings, ...reference.warnings],
      ...(options.probes === undefined ? {} : { probes: options.probes }),
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } finally {
    heartbeat?.stop();
    await releaseExport(referenceLease);
    await releaseExport(newLease);
  }
}
