import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectFolderName, startWatch } from '../../src/index.js';
import type { SettledOutcome, WatchEngine, WatchOptions } from '../../src/index.js';
import { expectRepoUntouched } from '../helpers/fingerprint.js';
import { runForwarder } from '../helpers/forwarder.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { listDirFull } from '../helpers/gitdir.js';
import { listFiles } from '../helpers/tree.js';

const QUIET_MS = 300;
const engines: WatchEngine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.close()));
});

async function startEngine(home: string, extra: Partial<WatchOptions> = {}) {
  const outcomes: SettledOutcome[] = [];
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  const engine = await startWatch({
    home,
    quietMs: QUIET_MS,
    ...extra,
    log: (line) => lines.push(line),
    onSettledHandled: (o) => {
      outcomes.push(o);
      waiters.splice(0).forEach((w) => w());
    },
  });
  engines.push(engine);
  const nextOutcome = async (count: number, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (outcomes.length < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} outcome(s); log:\n${lines.join('\n')}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  };
  return { engine, outcomes, lines, nextOutcome };
}

const stopPayload = (cwd: string, extra: object = {}) =>
  JSON.stringify({ hook_event_name: 'Stop', session_id: 'sess-int', cwd, ...extra });

describe('watch integration (real repo, server, forwarder and fs.watch)', () => {
  it('a Stop through the forwarder settles once and exports a file written before it', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'tracked.txt', 'committed');
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');
    const { engine, outcomes, lines, nextOutcome } = await startEngine(home);

    writeRepoFile(repo, 'written-before-stop.txt', 'hello from claude');
    writeRepoFile(repo, 'src/new/deep.ts', 'export const x = 1;\n');
    // The fingerprint is taken after the project files are written: Riron itself must change nothing.
    const gitDirBefore = listDirFull(join(repo, '.git'));
    await expectRepoUntouched(repo, async () => {
      const stopAt = Date.now();

      const run = await runForwarder(home, stopPayload(join(repo, 'src')));
      expect(run.code).toBe(0);
      expect(run.stdout).toBe('');
      expect(existsSync(join(home, 'hook-errors.log'))).toBe(false);

      await nextOutcome(1);
      expect(Date.now() - stopAt).toBeGreaterThanOrEqual(QUIET_MS - 50); // not before the quiet window
      // Nothing else arrives: exactly one settle for the one Stop.
      await new Promise((r) => setTimeout(r, QUIET_MS * 2));
      await engine.whenIdle();
    });

    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0];
    expect(outcome?.status).toBe('exported');
    if (outcome?.status !== 'exported') return;
    expect(outcome.settled.sessionId).toBe('sess-int');
    expect(outcome.destDir).toBe(join(home, 'snapshots', projectFolderName(outcome.settled.projectRoot), outcome.treeId));
    expect(listFiles(outcome.destDir)).toEqual(['src/new/deep.ts', 'tracked.txt', 'written-before-stop.txt']);
    expect(readFileSync(join(outcome.destDir, 'written-before-stop.txt'), 'utf8')).toBe('hello from claude');
    expect(lines.filter((l) => l.startsWith('settled '))).toHaveLength(1);
    expect(lines.some((l) => l.startsWith('event stop (Stop) session=sess-int'))).toBe(true);
    // Riron wrote nothing into the project (.git/objects and every timestamp included) and left no lease behind.
    expect(listFiles(repo).filter((f) => f.includes('riron'))).toEqual([]);
    expect(listDirFull(join(repo, '.git'))).toEqual(gitDirBefore);
    const projectDir = dirname(outcome.destDir);
    expect(readdirSync(join(projectDir, 'objects.leases'))).toEqual([]);
    expect(readdirSync(projectDir).filter((n) => n.startsWith('.objects-') || n.startsWith('objects.trash-') || n === 'objects.purge')).toEqual([]);
  });

  it('a low-disk purge is logged as a warning, after the export', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');
    const { nextOutcome, outcomes, lines } = await startEngine(home, { storeGuard: { freeSpaceBytes: async () => 3 * 1024 ** 3 } });

    expect((await runForwarder(home, stopPayload(repo))).code).toBe(0);
    await nextOutcome(1);

    expect(outcomes[0]?.status).toBe('exported');
    const warning = "warning: low disk space (3 GB free): Riron's object store for this project was cleared; the next snapshot rebuilds it";
    expect(lines).toContain(warning);
    expect(lines.findIndex((l) => l.startsWith('exported snapshot'))).toBeLessThan(lines.indexOf(warning));
    const projectDir = join(home, 'snapshots', projectFolderName(repo));
    expect(existsSync(join(projectDir, 'objects'))).toBe(false);
  });

  it('file activity after the Stop delays the settle, and the export has the late file', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');
    const { outcomes, nextOutcome } = await startEngine(home);

    expect((await runForwarder(home, stopPayload(repo))).code).toBe(0);
    const stopAt = Date.now();
    // Keep touching files for ~600 ms, longer than one quiet window.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 100));
      writeRepoFile(repo, `late-${i}.txt`, String(i));
    }
    await nextOutcome(1);
    expect(Date.now() - stopAt).toBeGreaterThanOrEqual(600 + QUIET_MS - 100);
    const outcome = outcomes[0];
    expect(outcome?.status).toBe('exported');
    if (outcome?.status !== 'exported') return;
    expect(listFiles(outcome.destDir)).toContain('late-5.txt');
  });

  it('skips an export whose tree was already exported, and cleans incomplete folders first', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');

    // An interrupted export from an earlier run, next to where this project exports.
    const { realpathSync } = await import('node:fs');
    const projectDir = join(home, 'snapshots', projectFolderName(realpathSync(repo)));
    const stale = join(projectDir, 'deadbeef');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, '.riron-incomplete'), 'x');

    const { outcomes, lines, nextOutcome } = await startEngine(home);
    await runForwarder(home, stopPayload(repo));
    await nextOutcome(1);
    await runForwarder(home, stopPayload(repo));
    await nextOutcome(2);

    expect(outcomes.map((o) => o.status)).toEqual(['exported', 'skipped']);
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(projectDir).filter((n) => n.startsWith('.objects-'))).toEqual([]);
    expect(lines.some((l) => l.includes('already exported'))).toBe(true);
    // One export folder; the rest is the project's object store and the export bookkeeping (exports.state.json, exports.leases).
    expect(readdirSync(projectDir).filter((n) => !n.startsWith('objects') && !n.startsWith('exports.'))).toHaveLength(1);
    expect(readdirSync(join(projectDir, 'exports.leases'))).toEqual([]);
    expect(readdirSync(join(projectDir, 'objects.leases'))).toEqual([]);
  });

  it('a prompt-submit through the forwarder cancels the pending settle', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a.txt', 'a');
    commitAll(repo, 'init');
    const home = makeTempDir('riron-home-');
    const { engine, outcomes, lines } = await startEngine(home);

    await runForwarder(home, stopPayload(repo));
    await runForwarder(home, JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: 'more' }));
    await new Promise((r) => setTimeout(r, QUIET_MS * 3));
    await engine.whenIdle();
    expect(outcomes).toEqual([]);
    expect(lines.some((l) => l.startsWith('cancelled '))).toBe(true);
  });
});
