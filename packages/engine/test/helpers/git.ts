import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Tests may chmod things (e.g. unreadable files); make everything removable first.
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* already gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fresh empty directory under the OS temp dir, removed after the test. */
export function makeTempDir(prefix = 'riron-test-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

export interface GitOutput {
  stdout: string;
  stderr: string;
  status: number | null;
}

/** Test-side git runner. Deliberately independent of the engine's runGit. */
export function git(
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean; env?: Record<string, string> } = {},
): GitOutput {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

/** Initialises a throwaway repo on branch "main" with a local identity. */
export function createRepo(): string {
  const repo = makeTempDir('riron-repo-');
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Riron Test']);
  git(repo, ['config', 'user.email', 'test@riron.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  return repo;
}

export function writeRepoFile(repo: string, relPath: string, content: string | Buffer): void {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

export function commitAll(repo: string, message: string): void {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
}
