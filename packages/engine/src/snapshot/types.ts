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
}

export interface ExportResult {
  /** Absolute path of the export folder. */
  destDir: string;
  treeId: string;
  fileCount: number;
}

export interface SnapshotOptions {
  /** Per-git-call timeout. Default 5 minutes. */
  timeoutMs?: number;
  /** Where temporary index files are created. Default: the OS temp directory. */
  tempRoot?: string;
}

/** Name of the marker file present in an export folder until the export completes. */
export const INCOMPLETE_MARKER = '.riron-incomplete';
