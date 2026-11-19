import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoState } from './types.js';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects an in-progress operation from the git directory (read-only).
 * `gitDir` must be the per-worktree git dir (`git rev-parse --absolute-git-dir`).
 * `rebase-apply` is used by both `git rebase --apply` and `git am`; both report 'rebase'.
 * If several markers exist, the first match in this order wins.
 */
export async function detectRepoState(gitDir: string): Promise<RepoState> {
  const checks: Array<[RepoState, string[]]> = [
    ['rebase', ['rebase-merge', 'rebase-apply']],
    ['merge', ['MERGE_HEAD']],
    ['cherry-pick', ['CHERRY_PICK_HEAD']],
    ['revert', ['REVERT_HEAD']],
    ['bisect', ['BISECT_LOG']],
  ];
  for (const [state, names] of checks) {
    for (const name of names) {
      if (await exists(join(gitDir, name))) return state;
    }
  }
  return 'none';
}
