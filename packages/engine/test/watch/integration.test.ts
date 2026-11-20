import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectFolderName, startWatch } from '../../src/index.js';
import type { SettledOutcome, WatchEngine } from '../../src/index.js';
import { expectRepoUntouched } from '../helpers/fingerprint.js';
import { runForwarder } from '../helpers/forwarder.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { listFiles } from '../helpers/tree.js';

const QUIET_MS = 300;
const engines: WatchEngine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.close()));
});

async function startEngine(home: string) {
  const outcomes: SettledOutcome[] = [];
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  const engine = await startWatch({
    home,
    quietMs: QUIET_MS,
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
    // Riron wrote nothing into the project.
    expect(listFiles(repo).filter((f) => f.includes('riron'))).toEqual([]);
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
    expect(lines.some((l) => l.includes('already exported'))).toBe(true);
    expect(readdirSync(projectDir)).toHaveLength(1);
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
