import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ExportDestinationError,
  GitCommandError,
  NotAGitRepoError,
  captureSnapshot,
  disposeSnapshot,
  exportSnapshot,
} from '../../src/index.js';
import { expectRepoUntouched, fingerprintRepo } from '../helpers/fingerprint.js';
import { commitAll, createRepo, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { listFiles } from '../helpers/tree.js';

const isWindows = process.platform === 'win32';

/** Captures and exports `repo`, asserting the repo fingerprint is unchanged by both steps. */
async function captureAndExport(repo: string) {
  const dest = join(makeTempDir('riron-export-'), 'out');
  return expectRepoUntouched(repo, async () => {
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    const result = await exportSnapshot(snapshot, dest);
    await disposeSnapshot(snapshot);
    return { snapshot, result, dest };
  });
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');

describe('captureSnapshot + exportSnapshot', () => {
  it('1. exports staged, unstaged and untracked changes (working-tree content wins)', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'unstaged.txt', 'v1');
    writeRepoFile(repo, 'untouched.txt', 'same');
    commitAll(repo, 'init');

    writeRepoFile(repo, 'unstaged.txt', 'v2 (unstaged)');
    writeRepoFile(repo, 'staged.txt', 'staged');
    git(repo, ['add', 'staged.txt']);
    writeRepoFile(repo, 'untracked.txt', 'untracked');
    writeRepoFile(repo, 'restaged.txt', 'staged version');
    git(repo, ['add', 'restaged.txt']);
    writeRepoFile(repo, 'restaged.txt', 'modified again after staging');

    const { snapshot, dest } = await captureAndExport(repo);

    expect(listFiles(dest)).toEqual([
      'restaged.txt',
      'staged.txt',
      'unstaged.txt',
      'untouched.txt',
      'untracked.txt',
    ]);
    expect(read(dest, 'unstaged.txt')).toBe('v2 (unstaged)');
    expect(read(dest, 'staged.txt')).toBe('staged');
    expect(read(dest, 'untracked.txt')).toBe('untracked');
    expect(read(dest, 'restaged.txt')).toBe('modified again after staging');
    expect(read(dest, 'untouched.txt')).toBe('same');
    expect(snapshot.fileCount).toBe(5);
    expect(snapshot.repoState).toBe('none');
    expect(snapshot.warnings).toEqual([]);
    // Export hygiene: no .git folder, marker removed.
    expect(readdirSync(dest)).not.toContain('.git');
    expect(readdirSync(dest)).not.toContain('.riron-incomplete');
  });

  it('2. leaves ignored files (node_modules/, .env) out of the export', async () => {
    const repo = createRepo();
    writeRepoFile(repo, '.gitignore', 'node_modules/\n.env\n');
    writeRepoFile(repo, 'src/app.ts', 'export {};');
    writeRepoFile(repo, 'node_modules/pkg/index.js', 'module.exports = 1;');
    writeRepoFile(repo, '.env', 'SECRET=1');

    const { dest } = await captureAndExport(repo);

    expect(listFiles(dest)).toEqual(['.gitignore', 'src/app.ts']);
  });

  it('3. omits a tracked file that was deleted (unstaged) in the working tree', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'keep.txt', 'keep');
    writeRepoFile(repo, 'gone.txt', 'gone');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'dir/also-gone.txt', 'x');
    commitAll(repo, 'second');
    // delete from disk only; the index still lists the files
    rmSync(join(repo, 'gone.txt'));
    rmSync(join(repo, 'dir'), { recursive: true });
    expect(git(repo, ['status', '--porcelain']).stdout).toContain(' D gone.txt');

    const { dest } = await captureAndExport(repo);

    expect(listFiles(dest)).toEqual(['keep.txt']);
  });

  it('4. is deterministic: same files -> same treeId; one changed byte -> different treeId', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'hello');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'b.txt', 'untracked');

    const objectRoot = makeTempDir('riron-objects-');
    const capture = async () => {
      const snapshot = await expectRepoUntouched(repo, () => captureSnapshot(repo, { objectRoot }));
      await disposeSnapshot(snapshot);
      return snapshot;
    };
    const first = await capture();
    const second = await capture();
    expect(second.treeId).toBe(first.treeId);

    writeRepoFile(repo, 'b.txt', 'untrackee');
    const third = await capture();
    expect(third.treeId).not.toBe(first.treeId);
  });

  it('5. works on a detached HEAD', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', '1');
    commitAll(repo, 'one');
    writeRepoFile(repo, 'a.txt', '2');
    commitAll(repo, 'two');
    git(repo, ['checkout', '-q', '--detach', 'HEAD~1']);
    writeRepoFile(repo, 'wip.txt', 'wip');
    expect(fingerprintRepo(repo).branch).toBe('detached');

    const { snapshot, dest } = await captureAndExport(repo);

    expect(snapshot.headCommit).toBe(git(repo, ['rev-parse', 'HEAD']).stdout.trim());
    expect(read(dest, 'a.txt')).toBe('1');
    expect(read(dest, 'wip.txt')).toBe('wip');
  });

  it('6. works in a repository with no commits (headCommit is null)', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'first.txt', 'hi');
    git(repo, ['add', 'first.txt']);
    writeRepoFile(repo, 'second.txt', 'there');
    expect(fingerprintRepo(repo).head).toBeNull();

    const { snapshot, dest } = await captureAndExport(repo);

    expect(snapshot.headCommit).toBeNull();
    expect(listFiles(dest)).toEqual(['first.txt', 'second.txt']);
  });

  it('7. snapshots a rebase stopped on a conflict (repoState "rebase")', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'f.txt', 'base\n');
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeRepoFile(repo, 'f.txt', 'feature\n');
    commitAll(repo, 'feature change');
    git(repo, ['checkout', '-q', 'main']);
    writeRepoFile(repo, 'f.txt', 'main\n');
    commitAll(repo, 'main change');
    git(repo, ['checkout', '-q', 'feature']);
    const rebase = git(repo, ['rebase', 'main'], { allowFailure: true });
    expect(rebase.status).not.toBe(0);
    expect(git(repo, ['status', '--porcelain']).stdout).toContain('UU f.txt');

    const { snapshot, dest } = await captureAndExport(repo);

    expect(snapshot.repoState).toBe('rebase');
    expect(read(dest, 'f.txt')).toContain('<<<<<<<'); // working-tree content, conflict markers included
  });

  it('8. capture -> switch branches -> capture: invariant holds, treeIds track content', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'main content');
    commitAll(repo, 'main');
    git(repo, ['checkout', '-q', '-b', 'other']);
    writeRepoFile(repo, 'a.txt', 'other content');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);

    const objectRoot = makeTempDir('riron-objects-');
    const capture = async () => {
      const snapshot = await expectRepoUntouched(repo, () => captureSnapshot(repo, { objectRoot }));
      await disposeSnapshot(snapshot);
      return snapshot;
    };
    const onMain = await capture();
    git(repo, ['checkout', '-q', 'other']);
    const onOther = await capture();
    git(repo, ['checkout', '-q', 'main']);
    const backOnMain = await capture();

    expect(onOther.treeId).not.toBe(onMain.treeId);
    expect(backOnMain.treeId).toBe(onMain.treeId);
  });

  it.skipIf(isWindows)('9. preserves symlinks as symlinks', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'target.txt', 'target');
    symlinkSync('target.txt', join(repo, 'link.txt'));
    symlinkSync('does-not-exist', join(repo, 'dangling'));
    mkdirSync(join(repo, 'sub'));
    symlinkSync('../target.txt', join(repo, 'sub', 'up'));

    const { dest } = await captureAndExport(repo);

    for (const [name, target] of [
      ['link.txt', 'target.txt'],
      ['dangling', 'does-not-exist'],
      ['sub/up', '../target.txt'],
    ] as const) {
      expect(lstatSync(join(dest, name)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(dest, name))).toBe(target);
    }
    expect(lstatSync(join(dest, 'target.txt')).isSymbolicLink()).toBe(false);
  });

  it.skipIf(isWindows)('10. preserves the executable bit', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'run.sh', '#!/bin/sh\necho hi\n');
    chmodSync(join(repo, 'run.sh'), 0o755);
    writeRepoFile(repo, 'plain.txt', 'plain');
    chmodSync(join(repo, 'plain.txt'), 0o644);

    const { dest } = await captureAndExport(repo);

    expect(statSync(join(dest, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(statSync(join(dest, 'plain.txt')).mode & 0o111).toBe(0);
  });

  it('11. reports submodules in warnings and does not crash', async () => {
    const sub = createRepo();
    writeRepoFile(sub, 'inner.txt', 'inside the submodule');
    commitAll(sub, 'sub init');

    const repo = createRepo();
    writeRepoFile(repo, 'main.txt', 'main');
    commitAll(repo, 'init');
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/sub']);

    const { snapshot, dest } = await captureAndExport(repo);

    expect(snapshot.warnings).toHaveLength(1);
    expect(snapshot.warnings[0]).toContain('vendor/sub');
    expect(snapshot.fileCount).toBe(2); // main.txt + .gitmodules; the gitlink is not counted
    expect(listFiles(dest)).toEqual(['.gitmodules', 'main.txt']);
    expect(listFiles(dest)).not.toContain('vendor/sub/inner.txt');
  });

  it('12. handles spaces and non-ASCII characters in file names', async () => {
    const repo = createRepo();
    const names = ['my file.txt', 'café.md', 'dir with space/ünï côdé.txt', '日本語.txt', '-dash.txt'];
    names.forEach((name, i) => writeRepoFile(repo, name, `content ${i}`));

    const { snapshot, dest } = await captureAndExport(repo);

    expect(snapshot.fileCount).toBe(names.length);
    expect(listFiles(dest)).toEqual(names.map((n) => n.normalize('NFC')).sort());
    names.forEach((name, i) => expect(read(dest, name)).toBe(`content ${i}`));
  });

  it('13. works while .git/index.lock exists, and leaves the lock untouched', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'b.txt', 'b');
    const lock = join(repo, '.git', 'index.lock');
    writeFileSync(lock, 'held by the user\'s git');
    const lockStat = statSync(lock);
    expect(fingerprintRepo(repo).indexLockExists).toBe(true);

    const { dest } = await captureAndExport(repo);

    expect(listFiles(dest)).toEqual(['a.txt', 'b.txt']);
    expect(readFileSync(lock, 'utf8')).toBe('held by the user\'s git');
    expect(statSync(lock).mtimeMs).toBe(lockStat.mtimeMs);
  });

  it('14. refuses a non-empty destination (and leaves it untouched)', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    const dest = makeTempDir('riron-export-');
    writeFileSync(join(dest, 'precious.txt'), 'do not touch');

    await expectRepoUntouched(repo, async () => {
      await expect(exportSnapshot(snapshot, dest)).rejects.toBeInstanceOf(ExportDestinationError);
    });
    await disposeSnapshot(snapshot);

    expect(readdirSync(dest)).toEqual(['precious.txt']);
    expect(read(dest, 'precious.txt')).toBe('do not touch');
  });

  it('16. throws NotAGitRepoError for a plain folder', async () => {
    const plain = makeTempDir('riron-plain-');
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(plain)); // never discover a repo above the temp dir
    try {
      await expect(captureSnapshot(plain)).rejects.toBeInstanceOf(NotAGitRepoError);
      await expect(captureSnapshot(join(plain, 'missing'))).rejects.toBeInstanceOf(NotAGitRepoError);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('additional safety checks (beyond the 17 required)', () => {
  it('refuses to export into the repository being snapshotted', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });

    await expectRepoUntouched(repo, async () => {
      await expect(exportSnapshot(snapshot, join(repo, '.riron', 'out'))).rejects.toBeInstanceOf(
        ExportDestinationError,
      );
      await expect(exportSnapshot(snapshot, join(repo, '.git', 'out'))).rejects.toBeInstanceOf(
        ExportDestinationError,
      );
    });
    await disposeSnapshot(snapshot);
    expect(listFiles(repo).some((f) => f.startsWith('.riron'))).toBe(false);
  });

  it('skips (with a warning) a nested repository that has no commits instead of failing', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'scaffold/app/file.txt', 'x');
    git(join(repo, 'scaffold'), ['init', '-q']);
    writeRepoFile(repo, 'other/b.txt', 'b');

    const { snapshot, dest } = await captureAndExport(repo);

    expect(snapshot.warnings).toHaveLength(1);
    expect(snapshot.warnings[0]).toContain('scaffold');
    expect(listFiles(dest)).toEqual(['a.txt', 'other/b.txt']);
  });

  it('accepts an existing empty destination directory', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    const dest = makeTempDir('riron-export-');

    await captureAndExport(repo); // sanity
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    await exportSnapshot(snapshot, dest);
    await disposeSnapshot(snapshot);

    expect(listFiles(dest)).toEqual(['a.txt']);
  });

  it('refuses a snapshot that contains a file named like the incomplete-export marker', async () => {
    const repo = createRepo();
    writeRepoFile(repo, '.riron-incomplete', 'user file');
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    const dest = join(makeTempDir('riron-export-'), 'out');

    await expect(exportSnapshot(snapshot, dest)).rejects.toBeInstanceOf(ExportDestinationError);
    await disposeSnapshot(snapshot);
  });

  it('removes its temp index after success and after a git failure; repo untouched', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'ok.txt', 'ok');
    const tempRoot = makeTempDir('riron-temproot-');

    // The object store also lives under tempRoot by default (and stays there for the next capture);
    // only the temp index folders must be gone.
    const leftovers = () => readdirSync(tempRoot).filter((name) => name.startsWith('riron-index-'));
    await expectRepoUntouched(repo, async () => disposeSnapshot(await captureSnapshot(repo, { tempRoot })));
    expect(leftovers()).toEqual([]);

    const canMakeUnreadable = !isWindows && process.getuid?.() !== 0;
    if (canMakeUnreadable) {
      writeRepoFile(repo, 'secret.txt', 'x');
      chmodSync(join(repo, 'secret.txt'), 0o000);
      await expectRepoUntouched(repo, async () => {
        await expect(captureSnapshot(repo, { tempRoot })).rejects.toBeInstanceOf(GitCommandError);
      });
      expect(leftovers()).toEqual([]);
      // The failed capture released its lease.
      expect(readdirSync(join(tempRoot, 'objects.leases'))).toEqual([]);
    }
  });

  it('never creates commits, refs, stashes or worktrees (the object store of the repository does not change)', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'b.txt', 'b');
    const refsBefore = git(repo, ['for-each-ref']).stdout;
    const commitsBefore = git(repo, ['rev-list', '--all', '--count']).stdout;

    await captureAndExport(repo);

    expect(git(repo, ['for-each-ref']).stdout).toBe(refsBefore);
    expect(git(repo, ['rev-list', '--all', '--count']).stdout).toBe(commitsBefore);
    expect(git(repo, ['fsck', '--no-dangling', '--no-progress']).status).toBe(0);
  });
});
