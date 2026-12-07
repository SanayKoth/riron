import { runGit } from '../git/run.js';
import type { GitResult, RunGitOptions } from '../git/run.js';

/** How git is called; tests pass a recording wrapper to assert the environment of each call. */
export type GitRunner = (args: readonly string[], options: RunGitOptions) => Promise<GitResult>;

export interface TreeEntry {
  mode: string;
  /** Blob id. */
  oid: string;
}

/** Path -> mode and blob id for every file of a tree. */
export type TreeListing = Map<string, TreeEntry>;

export interface ChangedFiles {
  added: string[];
  modified: string[];
  deleted: string[];
}

const GITLINK_MODE = '160000';

/**
 * `git ls-tree -r -z --full-tree <tree>`, read from the one object database that holds the tree:
 * - the reference tree lives in the user's repository: pass no `objectDir` (a plain read; git
 *   never writes while reading, and nothing here sets an object directory or an alternate);
 * - a tree captured by Riron lives in Riron's per-project store: pass that store as `objectDir`
 *   (`GIT_OBJECT_DIRECTORY`), again with no alternates.
 * The two trees are never put into one object database: that would mean alternates or copying
 * objects near the repository, and either would touch the repository's `.git`.
 * Submodule entries (mode 160000) are left out: they have no files here.
 */
export async function listTree(
  repoRoot: string,
  treeId: string,
  options: { objectDir?: string; git?: GitRunner } = {},
): Promise<TreeListing> {
  const git = options.git ?? runGit;
  const result = await git(['ls-tree', '-r', '-z', '--full-tree', treeId], {
    cwd: repoRoot,
    ...(options.objectDir === undefined ? {} : { objectDir: options.objectDir }),
  });
  const listing: TreeListing = new Map();
  // "<mode> SP <type> SP <object> TAB <path>", NUL-separated.
  for (const entry of result.stdout.split('\0')) {
    if (entry === '') continue;
    const tab = entry.indexOf('\t');
    const [mode, , oid] = entry.slice(0, tab).split(' ');
    if (mode === undefined || oid === undefined || mode === GITLINK_MODE) continue;
    listing.set(entry.slice(tab + 1), { mode, oid });
  }
  return listing;
}

/** Added, modified (mode or blob id differs) and deleted paths, each sorted. */
export function diffListings(reference: TreeListing, next: TreeListing): ChangedFiles {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [path, entry] of next) {
    const before = reference.get(path);
    if (before === undefined) added.push(path);
    else if (before.mode !== entry.mode || before.oid !== entry.oid) modified.push(path);
  }
  for (const path of reference.keys()) if (!next.has(path)) deleted.push(path);
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}

/** Files that Riron may skip checks for: a root `*.md` (not `.mdx`), `LICENSE*`, `CHANGELOG*`, or a `docs/**` `*.md`. */
const DOCUMENTATION_ONLY = [/^[^/]+\.md$/, /^LICENSE[^/]*$/, /^CHANGELOG[^/]*$/, /^docs\/(?:.+\/)?[^/]+\.md$/];

export const DOCUMENTATION_ONLY_REASON = 'documentation-only change';

/**
 * True only when something changed, nothing was deleted, and every added or modified file is one
 * of the documentation files above. Everything else (`.mdx`, `.svg`, `.txt`, images: code can
 * import or read them) runs the checks. When unsure, run.
 */
export function isDocumentationOnly(changed: ChangedFiles): boolean {
  if (changed.deleted.length > 0) return false;
  const files = [...changed.added, ...changed.modified];
  return files.length > 0 && files.every((file) => DOCUMENTATION_ONLY.some((pattern) => pattern.test(file)));
}
