export type RepoState = 'none' | 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect';

export interface Snapshot {
  /** Git tree object ID of the captured working tree. */
  treeId: string;
  /** Absolute path of the repository's top-level working directory. */
  repoRoot: string;
  /** ISO 8601 capture time. */
  capturedAt: string;
  /** In-progress operation the repository was in when captured. */
  repoState: RepoState;
  /** HEAD commit ID, or null if the repository has no commits yet. */
  headCommit: string | null;
  /** Number of files (blobs, including symlinks) in the tree. Submodules are not counted. */
  fileCount: number;
  warnings: string[];
  /** Total size in bytes of the blobs in the captured tree (`git ls-tree -r -l`). Sizes the store's cap. */
  treeBytes: number;
  /**
   * Riron's persistent per-project object store (`<objectRoot>/objects`). The tree is only
   * readable through it, so export the snapshot at once and then `disposeSnapshot` it.
   * Absent for a tree that already exists in the repository (reference exports), which is read
   * from the repository's own objects.
   */
  objectDir?: string;
  /** This capture's lease file in `<objectRoot>/objects.leases`; `disposeSnapshot` removes it. */
  leasePath?: string;
  /** The folder holding every project's folder (`<home>/snapshots`); enables the global budget. */
  snapshotsRoot?: string;
}

export interface ExportResult {
  /** Absolute path of the export folder. */
  destDir: string;
  treeId: string;
  fileCount: number;
  /** Secret files that were left out (exports of a committed secret file). */
  secretPathsRemoved: string[];
}

export interface SnapshotOptions {
  /** Per-git-call timeout. Default 5 minutes. */
  timeoutMs?: number;
  /** Where temporary index files are created. Default: the OS temp directory. */
  tempRoot?: string;
  /**
   * The project's Riron-owned folder, such as `<home>/snapshots/<project>`, or a function of the
   * repository root. The object store is `<objectRoot>/objects`. Default: `tempRoot`, then the OS
   * temp directory. Never inside the repository.
   */
  objectRoot?: string | ((repoRoot: string) => string);
  /**
   * The folder holding every project's folder (`<home>/snapshots`). When set, `disposeSnapshot`
   * also enforces the global budget across all project stores in it. Engine callers pass it.
   */
  snapshotsRoot?: string;
  /** How long a capture waits for a running purge before failing. Default 30 s. */
  storeWaitMs?: number;
}

/** Name of the marker file present in an export folder until the export completes. */
export const INCOMPLETE_MARKER = '.riron-incomplete';
