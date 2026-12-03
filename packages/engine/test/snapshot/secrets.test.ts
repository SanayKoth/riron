import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  FAKE_ENV_FILES,
  captureSnapshot,
  disposeSnapshot,
  exportSnapshot,
  isSecretPath,
} from '../../src/index.js';
import type { Snapshot } from '../../src/index.js';
import { exportReference } from '../../src/reference/index.js';
import * as env from '../../src/run/env.js';
import * as secrets from '../../src/snapshot/secrets.js';
import { commitAll, createRepo, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { allFiles } from '../helpers/gitdir.js';

const SECRET = 'STRIPE_KEY=sk_live_REALSECRET\n';

/** Secret files, none of them ignored; some differ from another only by case or folder. */
const SECRET_FILES = [
  '.env',
  '.env.local',
  'config/.env.production',
  'nested/.ENV',
  'nested/.ENV.Local',
  'tools/.env/activate',
  'app/.env.d/inner.txt',
  'deep/a/b/.env',
];
const KEPT_FILES = ['.env.example', 'config/.env.sample', '.env.template', '.envrc', 'config/env.js', 'x.env', 'README.md'];

function repoWithSecrets(): string {
  const repo = createRepo();
  writeRepoFile(repo, 'README.md', 'hello');
  commitAll(repo, 'init');
  for (const file of SECRET_FILES) writeRepoFile(repo, file, SECRET);
  for (const file of KEPT_FILES.filter((f) => f !== 'README.md')) writeRepoFile(repo, file, file.includes('.env.') ? 'STRIPE_KEY=\n' : 'plain\n');
  return repo;
}

/** Every object in Riron's store alone (no alternates), as one latin1 string. */
function dumpObjects(repo: string, objectDir: string): string {
  const result = spawnSync('git', [`--git-dir=${join(repo, '.git')}`, 'cat-file', '--batch-all-objects', '--batch'], {
    env: { ...process.env, GIT_OBJECT_DIRECTORY: objectDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: '' },
    encoding: 'latin1',
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(result.status).toBe(0);
  return result.stdout;
}

describe('secret files never enter a snapshot', () => {
  it('6. un-ignored .env files: not in the export, REALSECRET in no file or object, a warning lists them', async () => {
    const repo = repoWithSecrets();
    const root = makeTempDir('riron-objects-');
    const dest = join(makeTempDir('riron-export-'), 'out');

    const snapshot = await captureSnapshot(repo, { objectRoot: root });
    try {
      // Before dispose: the object folder holds no byte of any secret file.
      const objects = dumpObjects(repo, snapshot.objectDir as string);
      expect(objects.length).toBeGreaterThan(100); // not vacuous: the other files' objects are there
      expect(objects).toContain('plain'); // content of .envrc, x.env, config/env.js
      expect(objects).not.toContain('REALSECRET');
      expect(objects).not.toContain('sk_live');
      await exportSnapshot(snapshot, dest);
    } finally {
      await disposeSnapshot(snapshot);
    }

    const files = allFiles(dest);
    expect(files.filter(isSecretPath)).toEqual([]);
    expect(files).toEqual([...KEPT_FILES].sort());
    for (const file of files) expect(readFileSync(join(dest, file), 'utf8')).not.toContain('REALSECRET');
    expect(readFileSync(join(dest, '.env.example'), 'utf8')).toBe('STRIPE_KEY=\n');
    expect(snapshot.fileCount).toBe(KEPT_FILES.length);

    const warnings = snapshot.warnings.filter((w) => w.includes('secret file'));
    expect(warnings).toHaveLength(1);
    const sorted = [...SECRET_FILES].sort();
    expect(warnings[0]).toBe(`secret files not snapshotted: ${sorted.slice(0, 5).join(', ')} (and ${sorted.length - 5} more)`);
    expect(snapshot.warnings.join('\n')).not.toContain('REALSECRET');
  });

  it('6b. a short list is named in full; a single file reads as singular; nothing left out, no warning', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    writeRepoFile(repo, '.env.example', 'K=\n');
    const root = makeTempDir('riron-objects-');
    const none = await captureSnapshot(repo, { objectRoot: root });
    await disposeSnapshot(none);
    expect(none.warnings).toEqual([]);

    writeRepoFile(repo, '.env', SECRET);
    const one = await captureSnapshot(repo, { objectRoot: root });
    await disposeSnapshot(one);
    expect(one.warnings).toEqual(['secret file not snapshotted: .env']);

    writeRepoFile(repo, 'x/.env.local', SECRET);
    const two = await captureSnapshot(repo, { objectRoot: root });
    await disposeSnapshot(two);
    expect(two.warnings).toEqual(['secret files not snapshotted: .env, x/.env.local']);
  });

  it('6c. an ignored .env is not reported (it was never going to be snapshotted); ignored templates stay out', async () => {
    const repo = createRepo();
    writeRepoFile(repo, '.gitignore', '.env\n.env.example\n');
    writeRepoFile(repo, '.env', SECRET);
    writeRepoFile(repo, '.env.example', 'K=\n');
    writeRepoFile(repo, '.env.sample', 'K=\n');
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    const dest = join(makeTempDir('riron-export-'), 'out');
    await exportSnapshot(snapshot, dest);
    await disposeSnapshot(snapshot);
    expect(snapshot.warnings).toEqual([]);
    expect(allFiles(dest)).toEqual(['.env.sample', '.gitignore']);
  });

  it('7. a committed .env is absent from the reference export and from the snapshot export', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    writeRepoFile(repo, '.env', SECRET);
    writeRepoFile(repo, 'config/.env.production', SECRET);
    writeRepoFile(repo, '.env.example', 'STRIPE_KEY=\n');
    commitAll(repo, 'oops, committed secrets');
    expect(git(repo, ['ls-files']).stdout).toContain('.env\n');
    writeRepoFile(repo, 'a.txt', 'changed');

    const home = makeTempDir('riron-home-');
    const reference = await exportReference(repo, 'HEAD', home);
    expect(allFiles(reference.exportDir)).toEqual(['.env.example', 'a.txt']);

    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    const dest = join(makeTempDir('riron-export-'), 'out');
    try {
      // The captured tree itself has no secret path (listing read through the snapshot's object folder).
      const listing = spawnSync('git', ['ls-tree', '-r', '--name-only', snapshot.treeId], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, GIT_OBJECT_DIRECTORY: snapshot.objectDir as string },
      });
      expect(listing.stdout.trim().split('\n')).toEqual(['.env.example', 'a.txt']);
      const result = await exportSnapshot(snapshot, dest);
      expect(result.secretPathsRemoved).toEqual([]);
    } finally {
      await disposeSnapshot(snapshot);
    }
    expect(allFiles(dest)).toEqual(['.env.example', 'a.txt']);
    expect(snapshot.warnings).toEqual(['secret files not snapshotted: .env, config/.env.production']);
  });

  it('7b. exporting a tree that holds secrets removes them from the index before checkout-index', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    writeRepoFile(repo, '.env', SECRET);
    writeRepoFile(repo, 'sub/.ENV.local', SECRET);
    writeRepoFile(repo, '.env.example', 'K=\n');
    commitAll(repo, 'init');
    const treeId = git(repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    const snapshot: Snapshot = {
      treeId,
      repoRoot: repo,
      capturedAt: new Date().toISOString(),
      repoState: 'none',
      headCommit: null,
      fileCount: 4,
      treeBytes: 0,
      warnings: [],
    };
    const dest = join(makeTempDir('riron-export-'), 'out');
    const result = await exportSnapshot(snapshot, dest);
    expect(result.secretPathsRemoved).toEqual(['.env', 'sub/.ENV.local']);
    expect(result.fileCount).toBe(2);
    expect(allFiles(dest)).toEqual(['.env.example', 'a.txt']);
  });

  it('9. isSecretPath', () => {
    for (const path of ['.env', '.ENV', '.env.local', '.env.production', 'a/b/.env', '.env.example.bak', 'a/.env/x', '.Env.d/y/z.txt', '.env.example/.env']) {
      expect(isSecretPath(path), path).toBe(true);
    }
    for (const path of ['.env.example', '.env.sample', '.env.template', '.ENV.EXAMPLE', 'a/.env.example', 'x.env', 'env', '.envrc', 'config/env.js', '', 'src/index.ts']) {
      expect(isSecretPath(path), path).toBe(false);
    }
  });

  it('9b. FAKE_ENV_FILES has one home: secrets.ts (the run harness imports it from there)', () => {
    expect(FAKE_ENV_FILES).toBe(secrets.FAKE_ENV_FILES);
    expect([...FAKE_ENV_FILES]).toEqual(['.env.example', '.env.sample', '.env.template']);
    expect('FAKE_ENV_FILES' in env).toBe(false);
    // Every allowed template is a non-secret path, and has a pathspec.
    for (const name of FAKE_ENV_FILES) expect(isSecretPath(name)).toBe(false);
    expect(secrets.TEMPLATE_PATHSPECS).toHaveLength(FAKE_ENV_FILES.length);
  });
});
