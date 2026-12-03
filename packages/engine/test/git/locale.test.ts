import { describe, expect, it, vi } from 'vitest';
import { captureSnapshot, disposeSnapshot } from '../../src/index.js';
import { buildGitEnv } from '../../src/git/run.js';
import { commitAll, createRepo, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { join } from 'node:path';

describe('git locale hardening', () => {
  it('forces LC_ALL and LANG to C and drops LANGUAGE', () => {
    const env = buildGitEnv(undefined, {
      LC_ALL: 'de_DE.UTF-8',
      LANG: 'de_DE.UTF-8',
      LANGUAGE: 'de',
      PATH: '/usr/bin',
    });
    expect(env.LC_ALL).toBe('C');
    expect(env.LANG).toBe('C');
    expect('LANGUAGE' in env).toBe(false);
    expect(env.PATH).toBe('/usr/bin');
  });

  it('still excludes a commit-less nested repo (with a warning) under a German locale', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    writeRepoFile(repo, 'scaffold/app/file.txt', 'x');
    git(join(repo, 'scaffold'), ['init', '-q']);

    vi.stubEnv('LANG', 'de_DE.UTF-8');
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    vi.stubEnv('LANGUAGE', 'de');
    try {
      const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
      await disposeSnapshot(snapshot);
      expect(snapshot.warnings).toHaveLength(1);
      expect(snapshot.warnings[0]).toContain('scaffold');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
