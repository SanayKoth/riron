import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { captureSnapshot, disposeSnapshot, exportSnapshot } from '../../src/index.js';
import { expectRepoUntouched } from '../helpers/fingerprint.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';

it('17. benchmark: capture + export of ~2,000 small files (logs only, never fails on time)', async () => {
  const repo = createRepo();
  for (let i = 0; i < 1000; i++) {
    writeRepoFile(repo, `src/pkg${i % 25}/file${i}.ts`, `export const n${i} = ${i};\n`);
  }
  commitAll(repo, 'bulk');
  for (let i = 1000; i < 2000; i++) {
    writeRepoFile(repo, `src/pkg${i % 25}/file${i}.ts`, `export const n${i} = ${i};\n`); // untracked
  }
  const dest = join(makeTempDir('riron-export-'), 'out');

  const { snapshot, captureMs, exportMs } = await expectRepoUntouched(repo, async () => {
    const t0 = performance.now();
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    const t1 = performance.now();
    await exportSnapshot(snapshot, dest);
    const t2 = performance.now();
    await disposeSnapshot(snapshot);
    return { snapshot, captureMs: t1 - t0, exportMs: t2 - t1 };
  });

  console.log(
    `[benchmark] ${snapshot.fileCount} files: capture ${captureMs.toFixed(0)} ms, ` +
      `export ${exportMs.toFixed(0)} ms, total ${(captureMs + exportMs).toFixed(0)} ms`,
  );
  expect(snapshot.fileCount).toBe(2000);
});
