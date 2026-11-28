import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reapStaleRuns } from '../../src/run/index.js';
import { makeTempDir } from '../helpers/git.js';
import { pidAlive, waitUntilDead } from '../helpers/run.js';

const spawned: number[] = [];

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});

/** A long-running detached Node process: its own session and process group, like an app run. */
function spawnDetachedFixture(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  const pid = child.pid as number;
  spawned.push(pid);
  return pid;
}

function writeRecord(home: string, runId: string, record: Record<string, unknown>): string {
  const runDir = join(home, 'runs', runId);
  mkdirSync(join(runDir, 'app'), { recursive: true });
  writeFileSync(join(runDir, 'app', 'f.txt'), 'x');
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(record));
  return runDir;
}

const baseRecord = (pid: number, extra: Record<string, unknown> = {}) => ({
  pid,
  pgid: pid,
  port: 1234,
  startedAt: new Date().toISOString(),
  command: [process.execPath, 'server.js'],
  ...extra,
});

describe('reapStaleRuns', () => {
  it('kills the process group of a stale run and removes its folder', async () => {
    const home = makeTempDir('riron-home-');
    const pid = spawnDetachedFixture();
    expect(pidAlive(pid)).toBe(true);
    const runDir = writeRecord(home, 'stale-1', baseRecord(pid));

    const result = await reapStaleRuns(home);
    expect(result.killed).toEqual(['stale-1']);
    expect(result.removed).toEqual(['stale-1']);
    await waitUntilDead(pid);
    expect(existsSync(runDir)).toBe(false);
  });

  it('removes the folder of a run whose process is already gone', async () => {
    const home = makeTempDir('riron-home-');
    const runDir = writeRecord(home, 'dead-1', baseRecord(2_000_000_000));
    const result = await reapStaleRuns(home);
    expect(result.killed).toEqual([]);
    expect(result.removed).toEqual(['dead-1']);
    expect(existsSync(runDir)).toBe(false);
  });

  it('does not kill a pid whose command no longer matches the recorded program', async () => {
    const home = makeTempDir('riron-home-');
    const pid = spawnDetachedFixture();
    const runDir = writeRecord(home, 'reused-1', baseRecord(pid, { command: ['definitely-not-this-program', 'x'] }));

    const result = await reapStaleRuns(home);
    expect(result.killed).toEqual([]);
    expect(result.mismatched).toEqual(['reused-1']);
    expect(result.warnings.join('\n')).toContain('not killed');
    expect(pidAlive(pid)).toBe(true);
    expect(existsSync(runDir)).toBe(false); // the record is stale either way
  });

  it('leaves the runs of a live engine alone', async () => {
    const home = makeTempDir('riron-home-');
    const pid = spawnDetachedFixture();
    const runDir = writeRecord(home, 'live-1', baseRecord(pid, { ownerPid: process.pid }));

    const result = await reapStaleRuns(home);
    expect(result.skipped).toEqual(['live-1']);
    expect(pidAlive(pid)).toBe(true);
    expect(existsSync(runDir)).toBe(true);
  });

  it('removes run folders without run.json only when they are older than an hour', async () => {
    const home = makeTempDir('riron-home-');
    const oldDir = join(home, 'runs', 'old');
    const freshDir = join(home, 'runs', 'fresh');
    mkdirSync(join(oldDir, 'app'), { recursive: true });
    mkdirSync(freshDir, { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(oldDir, twoHoursAgo, twoHoursAgo);

    const result = await reapStaleRuns(home);
    expect(result.removed).toEqual(['old']);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
  });

  it('does nothing when there is no runs folder', async () => {
    const home = makeTempDir('riron-home-');
    expect(await reapStaleRuns(home)).toEqual({ killed: [], removed: [], skipped: [], mismatched: [], warnings: [] });
  });
});
