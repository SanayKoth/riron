import { lstat, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitCommandError, NotAGitRepoError } from '../errors.js';
import { runGit } from '../git/run.js';
import { openObjectStore } from './object-store.js';
import { detectRepoState } from './repo-state.js';
import {
  SECRET_EXCLUDE_PATHSPECS,
  SECRET_LIST_PATHSPECS,
  SecretInSnapshotError,
  TEMPLATE_PATHSPECS,
  isSecretPath,
} from './secrets.js';
import { releaseLease } from './store.js';
import { withTempIndex } from './temp-index.js';
import type { Snapshot, SnapshotOptions } from './types.js';

const GITLINK_MODE = '160000';
const MAX_ADD_ATTEMPTS = 3;
const MAX_LISTED_SECRETS = 5;
/** `git add` with a pathspec that matches nothing (a template that does not exist). */
const NO_MATCH = /did not match any files/;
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

type GitFn = (args: string[], extra?: { indexFile?: string; okExitCodes?: number[]; input?: string }) => Promise<{ stdout: string }>;

/**
 * `git add -A` into the temp index, leaving out secret files (their content is never hashed) and
 * then adding the allowed templates back. A nested repository with no commits makes git abort
 * the whole add, so such paths are excluded (and returned, to be reported as warnings) instead.
 */
async function addAll(git: GitFn, indexFile: string): Promise<string[]> {
  const excluded: string[] = [];
  const nestedExcludes = () => excluded.map((p) => `:(exclude,literal)${p}`);
  for (let attempt = 1; ; attempt++) {
    try {
      await git(['add', '-A', '--', '.', ...SECRET_EXCLUDE_PATHSPECS, ...nestedExcludes()], { indexFile });
      break;
    } catch (error) {
      if (!(error instanceof GitCommandError) || attempt >= MAX_ADD_ATTEMPTS) throw error;
      const found = [...error.stderr.matchAll(EMBEDDED_WITHOUT_COMMIT)]
        .map((m) => m[1] as string)
        .filter((p) => !excluded.includes(p));
      if (found.length === 0) throw error;
      excluded.push(...found);
    }
  }
  // One call per template: git fails the whole add when any one pathspec matches nothing.
  for (const spec of TEMPLATE_PATHSPECS) {
    try {
      await git(['add', '-A', '--', spec, ...nestedExcludes()], { indexFile });
    } catch (error) {
      if (!(error instanceof GitCommandError && NO_MATCH.test(error.stderr))) throw error;
    }
  }
  return excluded;
}

/** Secret files that exist in the working tree and are therefore left out of the snapshot. */
async function findLeftOutSecrets(git: GitFn, repoRoot: string): Promise<string[]> {
  const listing = (
    await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SECRET_LIST_PATHSPECS])
  ).stdout;
  const found = new Set<string>();
  for (const path of listing.split('\0')) {
    if (path === '' || !isSecretPath(path)) continue;
    if ((await lstat(join(repoRoot, path)).catch(() => null)) !== null) found.add(path);
  }
  return [...found].sort();
}

function describeSecrets(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_LISTED_SECRETS).join(', ');
  const more = paths.length - MAX_LISTED_SECRETS;
  return `${paths.length === 1 ? 'secret file' : 'secret files'} not snapshotted: ${shown}${more > 0 ? ` (and ${more} more)` : ''}`;
}

/**
 * Captures the full working tree (tracked, staged, unstaged and untracked files, minus
 * everything .gitignore excludes and minus secret files, see secrets.ts) as a git tree object,
 * without touching the user's index, refs, branches, stashes or worktrees.
 *
 * Nothing is written into the repository, and git never looks at the repository's objects: every
 * call that reads or writes the captured objects runs with GIT_OBJECT_DIRECTORY set to Riron's
 * persistent per-project store (`snapshot.objectDir`, `<objectRoot>/objects`) and no alternates.
 * Git "freshens" (touches the mtime of) every existing object it meets while writing, even
 * through alternates; this way it only ever freshens files in the store. The first capture writes
 * every blob and tree, later ones only what the store lacks. The tree is readable only through
 * the store, so export the snapshot at once and then call `disposeSnapshot`, which releases the
 * capture's lease and applies the store's size, age and disk rules. A tree ID alone is never kept
 * for later.
 */
export async function captureSnapshot(
  repoPath: string,
  options: SnapshotOptions = {},
): Promise<Snapshot> {
  const { timeoutMs, tempRoot } = options;
  const repoRoot = await resolveTopLevel(repoPath, timeoutMs);
  // The lease is taken before any git call that touches the store. Only `rev-parse --show-toplevel`
  // runs earlier: it just reads the repository, and objectRoot may be a function of repoRoot.
  const { objectDir, leasePath } = await openObjectStore(repoRoot, options);
  try {
    // Plain calls read the user's repository only: no store, no index, nothing written.
    const plain = (args: string[], extra: { indexFile?: string; okExitCodes?: number[] } = {}) =>
      runGit(args, { cwd: repoRoot, timeoutMs, ...extra });
    // Everything that can write or read the captured objects goes through this one wrapper.
    const git: GitFn = (args, extra = {}) => runGit(args, { cwd: repoRoot, timeoutMs, objectDir, ...extra });

    const gitDir = stripNewline((await plain(['rev-parse', '--absolute-git-dir'])).stdout);

    // Exit 1 (with --quiet) means HEAD does not resolve: a repository with no commits.
    const head = await plain(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
      okExitCodes: [1],
    });
    const headCommit = head.exitCode === 0 ? head.stdout.trim() : null;

    const { treeId, lsTree, skippedRepos } = await withTempIndex(tempRoot, async (indexFile) => {
      const skippedRepos = await addAll(git, indexFile);
      const treeId = (await git(['write-tree'], { indexFile })).stdout.trim();
      const lsTree = (await git(['ls-tree', '-r', '-l', '-z', '--full-tree', treeId])).stdout;
      return { treeId, lsTree, skippedRepos };
    });

    // Entry format with -l: "<mode> SP <type> SP <object> SP <size, padded> TAB <path>", NUL-separated.
    let fileCount = 0;
    let treeBytes = 0;
    const warnings: string[] = skippedRepos.map(
      (path) => `Nested git repository without commits is not included in the snapshot: ${path}`,
    );
    const submodules: string[] = [];
    const secretsInTree: string[] = [];
    for (const entry of lsTree.split('\0')) {
      if (entry === '') continue;
      const tab = entry.indexOf('\t');
      const [mode, , , size] = entry.slice(0, tab).split(/ +/);
      const path = entry.slice(tab + 1);
      if (isSecretPath(path)) secretsInTree.push(path);
      if (mode === GITLINK_MODE) {
        submodules.push(`Submodule contents are not included in the snapshot: ${path}`);
      } else {
        fileCount += 1;
        treeBytes += Number(size) || 0;
      }
    }
    // The pathspecs should have kept these out; if one got in anyway, nothing is exported.
    if (secretsInTree.length > 0) throw new SecretInSnapshotError(secretsInTree);

    // A pure read of the repository (its own index and ignore rules); sparse indexes need its objects.
    const leftOut = await findLeftOutSecrets(plain, repoRoot);
    if (leftOut.length > 0) warnings.push(describeSecrets(leftOut));
    warnings.push(...submodules);

    return {
      treeId,
      repoRoot,
      capturedAt: new Date().toISOString(),
      repoState: await detectRepoState(gitDir),
      headCommit,
      fileCount,
      warnings,
      treeBytes,
      objectDir,
      leasePath,
      ...(options.snapshotsRoot === undefined ? {} : { snapshotsRoot: options.snapshotsRoot }),
    };
  } catch (error) {
    await releaseLease(leasePath);
    throw error;
  }
}
