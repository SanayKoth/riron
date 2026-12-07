import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CACHE_PURGE_MARKER,
  CacheBusyError,
  acquireCacheLease,
  applyCacheRetention,
  cleanupCacheLeftovers,
  dependencyHashOf,
  entryPath,
  fingerprintOf,
  readCached,
  releaseCacheLease,
  toolVersion,
  writeCached,
} from '../../src/checks/cache.js';
import { CHECKS_VERSION } from '../../src/checks/types.js';
import type { FingerprintInput } from '../../src/checks/types.js';
import { makeTempDir } from '../helpers/git.js';
import { writeFiles } from '../helpers/run.js';
import { result } from './helpers.js';

const treeId = (n: number): string => n.toString(16).padStart(40, '0');

const input = (extra: Partial<FingerprintInput> = {}): FingerprintInput => ({
  checkId: 'typecheck',
  argv: ['npm', 'run', 'typecheck'],
  scriptText: 'tsc --noEmit',
  packageManager: 'npm',
  packageManagerVersion: '11.0.0',
  nodeVersion: 'v24.0.0',
  dependencyHash: 'abc',
  checksVersion: CHECKS_VERSION,
  order: ['build', 'typecheck'],
  ...extra,
});

describe('the fingerprint', () => {
  it('is stable, and changes with every input', () => {
    const base = fingerprintOf(input());
    expect(fingerprintOf(input())).toEqual(base);
    expect(base.short).toBe(base.full.slice(0, 8));
    const changed: Partial<FingerprintInput>[] = [
      { argv: ['npm', 'run', 'tsc'] },
      { scriptText: 'tsc --noEmit -p x' },
      { packageManager: 'pnpm' },
      { packageManagerVersion: '11.0.1' },
      { nodeVersion: 'v24.0.1' },
      { dependencyHash: 'abd' },
      { checksVersion: 'checks-2' },
      { order: ['typecheck'] },
      { checkId: 'build' },
    ];
    for (const extra of changed) expect(fingerprintOf(input(extra)).full, JSON.stringify(extra)).not.toBe(base.full);
  });

  it('hashes the lockfile and package.json of a folder', () => {
    const a = makeTempDir('riron-dep-');
    writeFiles(a, { 'package.json': '{"a":1}', 'package-lock.json': 'lock1' });
    const hash = dependencyHashOf(a);
    expect(dependencyHashOf(a)).toBe(hash);
    writeFiles(a, { 'package-lock.json': 'lock2' });
    expect(dependencyHashOf(a)).not.toBe(hash);
    const b = makeTempDir('riron-dep-');
    writeFiles(b, { 'package.json': '{"a":1}', 'package-lock.json': 'lock2' });
    expect(dependencyHashOf(b)).toBe(dependencyHashOf(a));
    writeFiles(b, { 'package.json': '{"a":2}' });
    expect(dependencyHashOf(b)).not.toBe(dependencyHashOf(a));
  });

  it('reads the Node version from the PATH it is given, not from process.version', async () => {
    const work = makeTempDir('riron-tools-');
    const binA = makeTempDir('riron-bin-');
    const binB = makeTempDir('riron-bin-');
    for (const [bin, version] of [[binA, 'v20.1.2'], [binB, 'v24.9.9']] as const) {
      writeFileSync(join(bin, 'node'), `#!/bin/sh\necho ${version}\n`);
      chmodSync(join(bin, 'node'), 0o755);
    }
    expect(await toolVersion('node', `${binA}:/usr/bin:/bin`, work)).toBe('v20.1.2');
    expect(await toolVersion('node', `${binB}:/usr/bin:/bin`, work)).toBe('v24.9.9');
    expect(await toolVersion('node', '/nonexistent', work)).toBe('unknown');
  });
});

describe('reading and writing entries', () => {
  it('serves a stored result only when the fingerprint matches exactly', async () => {
    const dir = makeTempDir('riron-cache-');
    const stored = result('typecheck', { durationMs: 1234, peakRssMb: 321 });
    expect(await writeCached(dir, treeId(1), input(), stored)).toBe(true);
    expect(await readCached(dir, treeId(1), 'typecheck', fingerprintOf(input()))).toEqual(stored);
    expect(await readCached(dir, treeId(2), 'typecheck', fingerprintOf(input()))).toBeNull(); // another tree
    const others: Partial<FingerprintInput>[] = [{ nodeVersion: 'v25' }, { dependencyHash: 'zzz' }, { scriptText: 'tsc' }, { argv: ['x'] }, { order: ['typecheck'] }];
    for (const extra of others) expect(await readCached(dir, treeId(1), 'typecheck', fingerprintOf(input(extra))), JSON.stringify(extra)).toBeNull();
    // the entry records the order of the run copy
    const file = entryPath(dir, treeId(1), 'typecheck', fingerprintOf(input()));
    expect(JSON.parse(readFileSync(file, 'utf8')).order).toEqual(['build', 'typecheck']);
  });

  it('a fingerprint that collides in the file name but differs in full is a miss', async () => {
    const dir = makeTempDir('riron-cache-');
    await writeCached(dir, treeId(1), input(), result('typecheck'));
    const fp = fingerprintOf(input());
    const file = entryPath(dir, treeId(1), 'typecheck', fp);
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...entry, fingerprint: `${fp.short}${'0'.repeat(56)}` }));
    expect(await readCached(dir, treeId(1), 'typecheck', fp)).toBeNull();
  });

  it.each(['riron-timeout', 'riron-memory-limit', 'killed-externally'] as const)('never caches a result that ended with %s', async (endReason) => {
    const dir = makeTempDir('riron-cache-');
    expect(await writeCached(dir, treeId(1), input(), result('typecheck', { endReason, exitCode: null }))).toBe(false);
    expect(existsSync(join(dir, treeId(1)))).toBe(false);
  });

  it('writes atomically: no temp file stays behind, concurrent writes leave one valid file', async () => {
    const dir = makeTempDir('riron-cache-');
    await Promise.all(Array.from({ length: 12 }, (_, index) => writeCached(dir, treeId(1), input(), result('typecheck', { durationMs: index }))));
    const names = readdirSync(join(dir, treeId(1)));
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^typecheck-[0-9a-f]{8}\.json$/);
    const stored = await readCached(dir, treeId(1), 'typecheck', fingerprintOf(input()));
    expect(stored?.checkId).toBe('typecheck');
  });

  it('an unreadable or truncated entry is a miss', async () => {
    const dir = makeTempDir('riron-cache-');
    await writeCached(dir, treeId(1), input(), result('typecheck'));
    writeFileSync(entryPath(dir, treeId(1), 'typecheck', fingerprintOf(input())), '{"fingerprint": ');
    expect(await readCached(dir, treeId(1), 'typecheck', fingerprintOf(input()))).toBeNull();
  });
});

function age(dir: string, treeNumber: number, secondsAgo: number): void {
  const when = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(join(dir, treeId(treeNumber)), when, when);
}

describe('retention', () => {
  async function populate(count: number): Promise<string> {
    const dir = makeTempDir('riron-cache-');
    for (let n = 1; n <= count; n += 1) {
      await writeCached(dir, treeId(n), input(), result('typecheck'));
      age(dir, n, (count - n + 1) * 100); // tree 1 is the oldest
    }
    return dir;
  }

  it('keeps the newest 20 trees by last use and removes the rest', async () => {
    const dir = await populate(25);
    const outcome = await applyCacheRetention(dir);
    expect(outcome.removed.map((path) => path.slice(dir.length + 1))).toEqual([1, 2, 3, 4, 5].map(treeId));
    const left = readdirSync(dir).filter((name) => /^[0-9a-f]{40}$/.test(name));
    expect(left).toHaveLength(20);
    expect(readdirSync(dir).some((name) => name.startsWith('checks.trash-'))).toBe(false);
    expect(existsSync(join(dir, CACHE_PURGE_MARKER))).toBe(false);
  });

  it('always keeps the current reference, even if it is the oldest', async () => {
    const dir = await populate(22);
    const outcome = await applyCacheRetention(dir, { protect: [treeId(1)] });
    expect(outcome.removed.map((path) => path.slice(dir.length + 1))).toEqual([2].map(treeId)); // 22 trees: keep 20 newest + tree 1
    expect(existsSync(join(dir, treeId(1)))).toBe(true);
  });

  it('keeps a tree that has a live lease', async () => {
    const dir = await populate(23);
    const lease = await acquireCacheLease(dir, treeId(1));
    try {
      const outcome = await applyCacheRetention(dir);
      expect(outcome.removed.map((path) => path.slice(dir.length + 1))).toEqual([2, 3].map(treeId));
      expect(existsSync(join(dir, treeId(1)))).toBe(true);
    } finally {
      await releaseCacheLease(lease);
    }
    expect((await applyCacheRetention(dir)).removed.map((path) => path.slice(dir.length + 1))).toEqual([treeId(1)]);
  });

  it('a lease taken between the marker and the listing is seen (nothing is removed from under it)', async () => {
    const dir = await populate(21);
    let lease;
    const outcome = await applyCacheRetention(dir, {
      hooks: {
        afterMarker: async () => {
          // the marker is on disk, so a new user must wait: it cannot get a lease now
          await expect(acquireCacheLease(dir, treeId(1), { waitMs: 0, pollMs: 1, sleep: () => Promise.resolve() })).rejects.toBeInstanceOf(CacheBusyError);
        },
      },
    });
    expect(outcome.removed).toHaveLength(1);
    lease = await acquireCacheLease(dir, treeId(5)); // after retention the marker is gone
    await releaseCacheLease(lease);
  });

  it('a fresh marker from another retention run skips the run; a stale one is taken over', async () => {
    const dir = await populate(23);
    writeFileSync(join(dir, CACHE_PURGE_MARKER), 'other\n');
    expect((await applyCacheRetention(dir)).removed).toEqual([]);
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(join(dir, CACHE_PURGE_MARKER), old, old);
    expect((await applyCacheRetention(dir)).removed).toHaveLength(3);
  });

  it('removes leftovers of a killed engine', async () => {
    const dir = await populate(1);
    mkdirSync(join(dir, 'checks.trash-abc'));
    const stale = join(dir, CACHE_PURGE_MARKER);
    writeFileSync(stale, 'x');
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(stale, old, old);
    const removed = await cleanupCacheLeftovers(dir);
    expect(removed.map((path) => path.slice(dir.length + 1)).sort()).toEqual([CACHE_PURGE_MARKER, 'checks.trash-abc']);
  });

  it('a lease whose process is gone does not protect a tree', async () => {
    const dir = await populate(22);
    mkdirSync(join(dir, 'checks.leases'), { recursive: true });
    writeFileSync(join(dir, 'checks.leases', `${treeId(1)}.99999999-aaaaaa`), 'x');
    const outcome = await applyCacheRetention(dir);
    expect(outcome.removed.map((path) => path.slice(dir.length + 1))).toEqual([1, 2].map(treeId));
  });
});
