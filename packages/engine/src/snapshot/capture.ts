import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GitCommandError, NotAGitRepoError } from '../errors.js';
import { runGit } from '../git/run.js';
import { detectRepoState } from './repo-state.js';
import { withTempIndex } from './temp-index.js';
import type { Snapshot, SnapshotOptions } from './types.js';

const GITLINK_MODE = '160000';
const MAX_ADD_ATTEMPTS = 3;
/** `git add` refuses to index a nested repository that has no commit yet. */
const EMBEDDED_WITHOUT_COMMIT = /^error: '(.+)\/' does not have a commit checked out$/gm;

function stripNewline(s: string): string {
  return s.replace(/\r?\n$/, '');
}

async function resolveTopLevel(repoPath: string, timeoutMs?: number): Promise<string> {
  const absolute = resolve(repoPath);
  try {
    if (!(await stat(absolute)).isDirectory()) {
      throw new NotAGitRepoError(absolute, 'not a directory');
    }
  } catch (error) {
    if (error instanceof NotAGitRepoError) throw error;
    throw new NotAGitRepoError(absolute, 'path does not exist');
  }
  try {
    const { stdout } = await runGit(['rev-parse', '--show-toplevel'], {
      cwd: absolute,
      timeoutMs,
    });
    return stripNewline(stdout);
  } catch (error) {
    // git exits 128 for "not a git repository" and for bare repos / .git folders.
    if (error instanceof GitCommandError && error.exitCode === 128) {
      throw new NotAGitRepoError(absolute, error.stderr.trim());
    }
    throw error;
  }
}

/**
 * `git add -A` into the temp index. A nested repository with no commits makes git abort the
 * whole add, so such paths are excluded (and returned, to be reported as warnings) instead.
 */
async function addAll(
  git: (args: string[], extra: { indexFile: string }) => Promise<unknown>,
  indexFile: string,
): Promise<string[]> {
  const excluded: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const args =
      excluded.length === 0
        ? ['add', '-A']
        : ['add', '-A', '--', '.', ...excluded.map((p) => `:(exclude,literal)${p}`)];
    try {
      await git(args, { indexFile });
      return excluded;
    } catch (error) {
      if (!(error instanceof GitCommandError) || attempt >= MAX_ADD_ATTEMPTS) throw error;
      const found = [...error.stderr.matchAll(EMBEDDED_WITHOUT_COMMIT)]
        .map((m) => m[1] as string)
        .filter((p) => !excluded.includes(p));
      if (found.length === 0) throw error;
      excluded.push(...found);
    }
  }
}

/**
 * Captures the full working tree (tracked, staged, unstaged and untracked files, minus
 * everything .gitignore excludes) as a git tree object, without touching the user's
 * index, refs, branches, stashes or worktrees.
 *
 * Side effect, by design: `git add` writes blob/tree objects into the repository's object
 * store. They are unreferenced, so they never show up in status, branches or history.
 */
export async function captureSnapshot(
  repoPath: string,
  options: SnapshotOptions = {},
): Promise<Snapshot> {
  const { timeoutMs, tempRoot } = options;
  const repoRoot = await resolveTopLevel(repoPath, timeoutMs);
  const git = (args: string[], extra: { indexFile?: string; okExitCodes?: number[] } = {}) =>
    runGit(args, { cwd: repoRoot, timeoutMs, ...extra });

  const gitDir = stripNewline((await git(['rev-parse', '--absolute-git-dir'])).stdout);

  // Exit 1 (with --quiet) means HEAD does not resolve: a repository with no commits.
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
    okExitCodes: [1],
  });
  const headCommit = head.exitCode === 0 ? head.stdout.trim() : null;

  const { treeId, lsTree, skippedRepos } = await withTempIndex(tempRoot, async (indexFile) => {
    const skippedRepos = await addAll(git, indexFile);
    const treeId = (await git(['write-tree'], { indexFile })).stdout.trim();
    const lsTree = (await git(['ls-tree', '-r', '-z', '--full-tree', treeId])).stdout;
    return { treeId, lsTree, skippedRepos };
  });

  // Entry format: "<mode> SP <type> SP <object> TAB <path>" separated by NUL.
  let fileCount = 0;
  const warnings: string[] = skippedRepos.map(
    (path) => `Nested git repository without commits is not included in the snapshot: ${path}`,
  );
  for (const entry of lsTree.split('\0')) {
    if (entry === '') continue;
    const tab = entry.indexOf('\t');
    const [mode] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1);
    if (mode === GITLINK_MODE) {
      warnings.push(`Submodule contents are not included in the snapshot: ${path}`);
    } else {
      fileCount += 1;
    }
  }

  return {
    treeId,
    repoRoot,
    capturedAt: new Date().toISOString(),
    repoState: await detectRepoState(gitDir),
    headCommit,
    fileCount,
    warnings,
  };
}
