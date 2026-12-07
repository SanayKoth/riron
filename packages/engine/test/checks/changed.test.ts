import { chmodSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffListings, isDocumentationOnly, listTree } from '../../src/checks/changed.js';
import type { GitRunner } from '../../src/checks/changed.js';
import { buildGitEnv, runGit } from '../../src/git/run.js';
import type { RunGitOptions } from '../../src/git/run.js';
import { captureSnapshot, disposeSnapshot } from '../../src/index.js';
import { commitAll, createRepo, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { backdate, listDirFull } from '../helpers/gitdir.js';

describe('changed files from two object databases', () => {
  it('ls-tree on each tree in its own database gives added, modified and deleted paths; the git env of each call is asserted', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'keep.txt', 'same');
    writeRepoFile(repo, 'edit.txt', 'v1');
    writeRepoFile(repo, 'gone.txt', 'bye');
    writeRepoFile(repo, 'src/mode.sh', 'echo\n');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'edit.txt', 'v2');
    rmSync(join(repo, 'gone.txt'));
    writeRepoFile(repo, 'added/new.txt', 'new');
    git(repo, ['update-index', '--chmod=+x', 'src/mode.sh']);
    git(repo, ['reset', '-q']); // keep the index as HEAD; the mode change is in the working tree only
    chmodSync(join(repo, 'src/mode.sh'), 0o755);

    const dotGit = resolve(repo, git(repo, ['rev-parse', '--git-common-dir']).stdout.trim());
    backdate(dotGit);
    const before = listDirFull(dotGit);

    const root = makeTempDir('riron-objects-');
    const snapshot = await captureSnapshot(repo, { objectRoot: () => root });
    const referenceTree = git(repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    const calls: { args: readonly string[]; options: RunGitOptions }[] = [];
    const recording: GitRunner = (args, options) => {
      calls.push({ args, options });
      return runGit(args, options);
    };
    try {
      const reference = await listTree(repo, referenceTree, { git: recording });
      const next = await listTree(repo, snapshot.treeId, { objectDir: snapshot.objectDir as string, git: recording });
      expect(diffListings(reference, next)).toEqual({
        added: ['added/new.txt'],
        modified: ['edit.txt', 'src/mode.sh'],
        deleted: ['gone.txt'],
      });
    } finally {
      await disposeSnapshot(snapshot);
    }

    expect(calls.map((call) => call.args)).toEqual([
      ['ls-tree', '-r', '-z', '--full-tree', referenceTree],
      ['ls-tree', '-r', '-z', '--full-tree', snapshot.treeId],
    ]);
    const [referenceCall, nextCall] = calls.map((call) => ({ options: call.options, env: buildGitEnv(call.options.indexFile, process.env, call.options) }));
    // the reference: a plain read of the user's repository, no object directory, no alternates
    expect(referenceCall?.options.objectDir).toBeUndefined();
    expect(referenceCall?.env.GIT_OBJECT_DIRECTORY).toBeUndefined();
    expect(referenceCall?.env.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBeUndefined();
    // the new tree: only Riron's store, no alternates
    expect(nextCall?.env.GIT_OBJECT_DIRECTORY).toBe(snapshot.objectDir);
    expect(nextCall?.env.GIT_OBJECT_DIRECTORY?.startsWith(root)).toBe(true);
    expect(nextCall?.env.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBeUndefined();
    // and nothing in the git common dir changed, timestamps included
    expect(listDirFull(dotGit)).toEqual(before);
  });

  it('the new tree is not readable through the repository, so one database cannot answer both', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'b.txt', 'only in the working tree');
    const snapshot = await captureSnapshot(repo, { objectRoot: () => makeTempDir('riron-objects-') });
    try {
      await expect(listTree(repo, snapshot.treeId)).rejects.toThrow();
    } finally {
      await disposeSnapshot(snapshot);
    }
  });

  it('leaves submodule entries out', async () => {
    const entries = '100644 blob aaa\ta.txt\u0000160000 commit bbb\tsub\u0000';
    const fake: GitRunner = () => Promise.resolve({ stdout: entries, stderr: '', exitCode: 0 });
    expect([...(await listTree('/x', 'tree', { git: fake })).keys()]).toEqual(['a.txt']);
  });
});

describe('documentation-only triage', () => {
  const changed = (added: string[] = [], modified: string[] = [], deleted: string[] = []) => ({ added, modified, deleted });

  it('skips only added or modified *.md, LICENSE*, CHANGELOG* and docs/**/*.md', () => {
    expect(isDocumentationOnly(changed(['README.md']))).toBe(true);
    expect(isDocumentationOnly(changed(['LICENSE'], ['CHANGELOG.md', 'LICENSE-MIT']))).toBe(true);
    expect(isDocumentationOnly(changed([], ['docs/tasks/task-07.md', 'docs/a/b/c.md']))).toBe(true);
  });

  it('runs the checks for everything else', () => {
    expect(isDocumentationOnly(changed([], []))).toBe(false); // nothing changed: not a documentation change
    expect(isDocumentationOnly(changed(['README.md', 'src/a.ts']))).toBe(false);
    for (const path of ['page.mdx', 'logo.svg', 'notes.txt', 'img/a.png', 'docs/diagram.svg', 'packages/x/README.md', 'docs.md/a.js']) {
      expect(isDocumentationOnly(changed([], [path])), path).toBe(false);
    }
  });

  it('a deleted markdown file runs the checks', () => {
    expect(isDocumentationOnly(changed([], ['README.md'], ['docs/old.md']))).toBe(false);
    expect(isDocumentationOnly(changed([], [], ['README.md']))).toBe(false);
  });
});
