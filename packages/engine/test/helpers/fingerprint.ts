import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { git } from './git.js';

export interface RepoFingerprint {
  status: string;
  indexSha256: string | null;
  refs: string;
  head: string | null;
  branch: string;
  stash: string;
  worktrees: string;
  indexLockExists: boolean;
}

/**
 * Records everything Riron promises not to change. Uses GIT_OPTIONAL_LOCKS=0 so that taking
 * the fingerprint itself never refreshes (rewrites) the index.
 */
export function fingerprintRepo(repoPath: string): RepoFingerprint {
  const run = (args: string[], allowFailure = false) =>
    git(repoPath, args, { allowFailure, env: { GIT_OPTIONAL_LOCKS: '0' } });

  const gitDir = run(['rev-parse', '--absolute-git-dir']).stdout.trim();
  const indexPath = join(gitDir, 'index');
  const head = run(['rev-parse', 'HEAD'], true);
  const branch = run(['symbolic-ref', '-q', 'HEAD'], true);

  return {
    status: run(['status', '--porcelain=v2', '-z', '--untracked-files=all']).stdout,
    indexSha256: existsSync(indexPath)
      ? createHash('sha256').update(readFileSync(indexPath)).digest('hex')
      : null,
    refs: run(['for-each-ref']).stdout,
    head: head.status === 0 ? head.stdout.trim() : null,
    branch: branch.status === 0 ? branch.stdout.trim() : 'detached',
    stash: run(['stash', 'list']).stdout,
    worktrees: run(['worktree', 'list', '--porcelain']).stdout,
    indexLockExists: existsSync(join(gitDir, 'index.lock')),
  };
}

/** Runs `action` and asserts the repository fingerprint is identical before and after. */
export async function expectRepoUntouched<T>(repoPath: string, action: () => Promise<T>): Promise<T> {
  const before = fingerprintRepo(repoPath);
  const result = await action();
  expect(fingerprintRepo(repoPath)).toEqual(before);
  return result;
}
