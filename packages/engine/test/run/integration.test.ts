import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureSnapshot, disposeSnapshot, exportSnapshot, startApp } from '../../src/index.js';
import { expectRepoUntouched } from '../helpers/fingerprint.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { HTTP_SERVER_JS, FAKE_MODULE_FILES, SECRET_BASE_ENV, pidAlive, portIsFree, track } from '../helpers/run.js';
import { listFiles } from '../helpers/tree.js';

describe('snapshot -> export -> run, on a real git repo', () => {
  it('runs the exported working tree with the project node_modules and leaves the repo untouched', async () => {
    const repo = createRepo();
    writeRepoFile(repo, '.gitignore', 'node_modules/\n.env\n');
    writeRepoFile(repo, 'package.json', '{"name":"app","version":"1.0.0"}');
    writeRepoFile(repo, 'server.js', HTTP_SERVER_JS);
    writeRepoFile(repo, '.env.example', 'API_KEY=\n');
    commitAll(repo, 'init');
    // Working-tree changes that only the snapshot sees: an untracked file and an unstaged edit.
    writeRepoFile(repo, 'server.js', HTTP_SERVER_JS.replace('hello from fixture', 'hello from working tree'));
    writeRepoFile(repo, '.env', 'API_KEY=real-secret-value\n');
    for (const [rel, content] of Object.entries(FAKE_MODULE_FILES)) writeRepoFile(repo, rel, content);
    // .git is excluded here: expectRepoUntouched covers git state, and the object tests list .git byte for byte.
    const workTreeFiles = () => listFiles(repo).filter((file) => !file.startsWith('.git/'));
    const repoFilesBefore = workTreeFiles();

    const home = makeTempDir('riron-home-');
    const exportDir = join(makeTempDir('riron-export-'), 'out');

    const handle = await expectRepoUntouched(repo, async () => {
      const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
      await exportSnapshot(snapshot, exportDir);
      await disposeSnapshot(snapshot);
      const started = track(
        await startApp({
          home,
          exportDir,
          projectRoot: repo,
          recipe: { command: [process.execPath, 'server.js'], ready: { kind: 'http' } },
          baseEnv: SECRET_BASE_ENV,
        }),
      );
      expect(started.result.status).toBe('ready');
      expect(await (await fetch(started.result.url as string)).text()).toBe('hello from working tree');
      expect(await (await fetch(`${started.result.url}/mod`)).text()).toBe('fake-mod-loaded');
      const env = (await (await fetch(`${started.result.url}/env`)).json()) as Record<string, string>;
      expect(env.API_KEY).toBe('riron-fake-api_key'); // from .env.example; the real .env is never read
      expect(JSON.stringify(env)).not.toContain('real-secret-value');
      await started.stop();
      return started;
    });

    expect(pidAlive(handle.pid)).toBe(false);
    expect(await portIsFree(handle.result.port)).toBe(true);
    expect(workTreeFiles()).toEqual(repoFilesBefore);
    expect(listFiles(home).filter((file) => file.startsWith('runs/'))).toEqual([]);
  });
});
