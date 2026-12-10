import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CHECKS_DIR } from '../checks/cache.js';
import type { AcquireCacheOptions, CacheRetentionOptions } from '../checks/cache.js';
import { DOCUMENTATION_ONLY_REASON, diffListings, isDocumentationOnly, listTree } from '../checks/changed.js';
import type { ChangedFiles, GitRunner, TreeListing } from '../checks/changed.js';
import type { TimeoutPolicy } from '../checks/compare.js';
import { runChecks, skippedSection } from '../checks/run.js';
import type { ChecksOutcome } from '../checks/run.js';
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
  /** Run the fast checks (build, typecheck, lint, test) before the probes. Default true. */
  checks?: boolean;
  /** Fast checks only: write the report without a probe stage (the `check` command). */
  checksOnly?: boolean;
  /** Overrides for the fast checks (tests inject the cache folder, waiting, retention and a git recorder). */
  checkOptions?: {
    /** The project's check cache folder. Default `<home>/checks/<project>`. */
    cacheDir?: string;
    lease?: AcquireCacheOptions;
    retention?: CacheRetentionOptions;
    git?: GitRunner;
    baseEnv?: NodeJS.ProcessEnv;
    /** The floor and the factor of the new version's adaptive time limit (default 30 s and 5). */
    timeoutPolicy?: TimeoutPolicy;
    /** The clock behind every check's time limit. */
    clock?: { now?: () => number; tickMs?: number; suspendGapMs?: number };
    /** The clock and the limits of the install verification on a dependency-change turn. */
    install?: { now?: () => number; maxEntries?: number; maxMs?: number };
  };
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
  const useChecks = options.checks !== false;
  let newListing: TreeListing | undefined;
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
      // The new tree can only be read through Riron's own object store, and only while the capture's
      // lease holds it: list its files now, before disposeSnapshot lets the store be cleared.
      if (useChecks) {
        newListing = await listTree(snapshot.repoRoot, snapshot.treeId, {
          ...(snapshot.objectDir === undefined ? {} : { objectDir: snapshot.objectDir }),
          ...(options.checkOptions?.git === undefined ? {} : { git: options.checkOptions.git }),
        });
      }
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

    let checks: ChecksOutcome | undefined;
    let skipProbes: { status: 'compared' | 'skipped'; reason: string } | undefined;
    if (useChecks && newListing !== undefined) {
      // The reference tree is in the user's repository: a plain read, no object directory.
      const referenceListing = await listTree(snapshot.repoRoot, reference.treeId, {
        ...(options.checkOptions?.git === undefined ? {} : { git: options.checkOptions.git }),
      });
      const changed: ChangedFiles = diffListings(referenceListing, newListing);
      if (isDocumentationOnly(changed)) {
        checks = { section: skippedSection(DOCUMENTATION_ONLY_REASON, changed, startedAt), findings: [] };
        skipProbes = { status: 'skipped', reason: DOCUMENTATION_ONLY_REASON };
      } else {
        checks = await runChecks({
          home: options.home,
          projectRoot: snapshot.repoRoot,
          cacheDir: options.checkOptions?.cacheDir ?? join(options.home, CHECKS_DIR, projectFolderName(snapshot.repoRoot)),
          referenceExportDir: reference.exportDir,
          newExportDir,
          referenceTreeId: reference.treeId,
          newTreeId: snapshot.treeId,
          changed,
          recipe: options.recipe,
          startedAt,
          ...(options.checkOptions?.baseEnv === undefined ? {} : { baseEnv: options.checkOptions.baseEnv }),
          ...(options.checkOptions?.timeoutPolicy === undefined ? {} : { timeoutPolicy: options.checkOptions.timeoutPolicy }),
          ...(options.checkOptions?.clock === undefined ? {} : { clock: options.checkOptions.clock }),
          ...(options.checkOptions?.install === undefined ? {} : { install: options.checkOptions.install }),
          ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(heartbeat === undefined ? {} : { heartbeat }),
          ...(options.checkOptions?.lease === undefined ? {} : { lease: options.checkOptions.lease }),
          ...(options.checkOptions?.retention === undefined ? {} : { retention: options.checkOptions.retention }),
        });
        if (checks.findings.length > 0) skipProbes = { status: 'compared', reason: 'fast-check failure' };
        else if (options.checksOnly === true) skipProbes = { status: 'compared', reason: 'fast checks only' };
      }
    } else if (options.checksOnly === true) {
      skipProbes = { status: 'compared', reason: 'fast checks only' };
    }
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
      ...(checks === undefined ? {} : { checks: checks.section, checkFindings: checks.findings }),
      ...(skipProbes === undefined ? {} : { skipProbes }),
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
