import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { exportLeasePid, exportLeaseTree } from '../snapshot/export-retention.js';
import {
  PURGE_MARKER_STALE_MS,
  STORE_POLL_MS,
  STORE_WAIT_MS,
  createExclusive,
  errorCode,
  listLiveLeases,
  releaseLease,
  takeMarker,
} from '../snapshot/store.js';
import { LOCKFILES } from '../run/workspace.js';
import { CHECKS_VERSION } from './types.js';
import type { CheckId, CheckResult, FingerprintInput } from './types.js';

/**
 * The reference cache of fast-check results: `<home>/checks/<project>/<treeId>/<checkId>-<fp8>.json`.
 * Beside the tree folders the project folder holds (all Riron-owned): `checks.leases/` (one file
 * per user of a tree folder, `<treeId>.<pid>-<random>`, the shape of the export leases), the
 * marker `checks.purge` while retention deletes folders, and `checks.trash-*` folders being
 * deleted. The lease and purge protocol is the one of the exports (see `acquireExport`), built on
 * the same helpers.
 */
export const CHECKS_DIR = 'checks';
export const CACHE_LEASES_DIR = 'checks.leases';
export const CACHE_PURGE_MARKER = 'checks.purge';
export const CACHE_TRASH_PREFIX = 'checks.trash-';
/** Retention keeps the cache folders of this many trees per project (by last use), and always the current reference. */
export const KEEP_CACHED_TREES = 20;

const TREE_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const cachePaths = (projectDir: string) => ({
  leases: join(projectDir, CACHE_LEASES_DIR),
  marker: join(projectDir, CACHE_PURGE_MARKER),
});

// ---------- the fingerprint ----------

export interface Fingerprint {
  /** The whole hash; an entry is used only when this matches exactly. */
  full: string;
  /** The first 8 hex characters, in the file name. */
  short: string;
}

export function fingerprintOf(input: FingerprintInput): Fingerprint {
  // Fixed key order: the same input always hashes the same.
  const canonical = JSON.stringify([
    input.checkId,
    input.argv,
    input.scriptText,
    input.packageManager,
    input.packageManagerVersion,
    input.nodeVersion,
    input.dependencyHash,
    input.checksVersion,
    input.order,
  ]);
  const full = createHash('sha256').update(canonical).digest('hex');
  return { full, short: full.slice(0, 8) };
}

/** sha256 over the lockfile (if any) and package.json of one version's folder. */
export function dependencyHashOf(dir: string): string {
  const hash = createHash('sha256');
  for (const name of [...LOCKFILES, 'package.json']) {
    let content: Buffer | null = null;
    try {
      content = readFileSync(join(dir, name));
    } catch {
      /* not there */
    }
    hash.update(`${name}\0${content === null ? 'absent' : createHash('sha256').update(content).digest('hex')}\0`);
  }
  return hash.digest('hex');
}

const versionMemo = new Map<string, Promise<string>>();

/**
 * Runs `<bin> --version` through `execFile` with only PATH in its environment, the way a check
 * sees it, so a different Node on the run's PATH gives a different answer (not `process.version`).
 * `workDir` is a Riron-owned folder used as cwd and HOME. A tool that cannot be run gives `unknown`.
 */
export function toolVersion(bin: string, pathEnv: string | undefined, workDir: string): Promise<string> {
  const memoKey = `${bin}\0${pathEnv ?? ''}`;
  const known = versionMemo.get(memoKey);
  if (known !== undefined) return known;
  const pending = (async () => {
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    return new Promise<string>((resolveVersion) => {
      execFile(
        bin,
        ['--version'],
        {
          cwd: workDir,
          env: { ...(pathEnv === undefined ? {} : { PATH: pathEnv }), HOME: workDir, CI: '1', NO_UPDATE_NOTIFIER: '1' },
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
        },
        (error, stdout) => resolveVersion(error ? 'unknown' : stdout.trim().split('\n')[0] ?? 'unknown'),
      );
    });
  })();
  versionMemo.set(memoKey, pending);
  return pending;
}

export { CHECKS_VERSION };

// ---------- reading and writing entries ----------

export interface CacheEntry {
  fingerprint: string;
  checkId: CheckId;
  /** The checks that ran in the run copy up to and including this one (also part of the fingerprint). */
  order: CheckId[];
  input: FingerprintInput;
  storedAt: string;
  result: CheckResult;
}

export const entryPath = (cacheDir: string, treeId: string, checkId: CheckId, fingerprint: Fingerprint): string =>
  join(cacheDir, treeId, `${checkId}-${fingerprint.short}.json`);

/** Sets the tree folder's mtime (its "last used" time). */
async function touchTree(cacheDir: string, treeId: string, now: number): Promise<void> {
  const when = new Date(now);
  await utimes(join(cacheDir, treeId), when, when).catch((error: unknown) => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
}

/** The cached result of this check on this tree, or null. Used only when the stored fingerprint matches exactly. */
export async function readCached(
  cacheDir: string,
  treeId: string,
  checkId: CheckId,
  fingerprint: Fingerprint,
  now: number = Date.now(),
): Promise<CheckResult | null> {
  let text: string;
  try {
    text = await readFile(entryPath(cacheDir, treeId, checkId, fingerprint), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Partial<CacheEntry>;
    if (parsed.fingerprint !== fingerprint.full || parsed.checkId !== checkId || parsed.result === undefined) return null;
    if (parsed.result.endReason !== 'exited') return null; // never trust a could-not-verify result
    await touchTree(cacheDir, treeId, now);
    return parsed.result;
  } catch {
    return null; // unreadable: a miss
  }
}

/**
 * Stores a result atomically (temp file, then rename). Only a result of a command that ended by
 * itself is stored: a timeout, a memory kill or an external kill is `could-not-verify`, never cached.
 * Returns whether it was stored.
 */
export async function writeCached(
  cacheDir: string,
  treeId: string,
  input: FingerprintInput,
  result: CheckResult,
  now: number = Date.now(),
): Promise<boolean> {
  if (result.endReason !== 'exited') return false;
  const fingerprint = fingerprintOf(input);
  const file = entryPath(cacheDir, treeId, input.checkId, fingerprint);
  const folder = join(cacheDir, treeId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const entry: CacheEntry = {
    fingerprint: fingerprint.full,
    checkId: input.checkId,
    order: input.order,
    input,
    storedAt: new Date(now).toISOString(),
    result,
  };
  const temp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  await touchTree(cacheDir, treeId, now);
  return true;
}

// ---------- leases and retention ----------

export class CacheBusyError extends Error {
  override readonly name = 'CacheBusyError';
  constructor(waitedMs: number) {
    super(`Riron is clearing old check results for this project (waited ${Math.round(waitedMs / 1000)} s); try again`);
  }
}

export interface CacheLease {
  /** The project's cache folder. */
  cacheDir: string;
  treeId: string;
  /** The lease file; refresh it with the lease heartbeat and remove it with `releaseCacheLease`. */
  leasePath: string;
}

export interface AcquireCacheOptions {
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const releaseCacheLease = (lease: Pick<CacheLease, 'leasePath'> | undefined): Promise<void> => releaseLease(lease?.leasePath);

/**
 * Takes a lease on the cache folder of `treeId`. The same two-sided protocol as `acquireExport`:
 * the lease file is written first and only then is the purge marker looked for; retention writes
 * the marker first and only then lists the leases, so at least one of them sees the other and a
 * folder is never deleted from under a user. A stale marker (over 10 minutes) is removed.
 */
export async function acquireCacheLease(cacheDir: string, treeId: string, options: AcquireCacheOptions = {}): Promise<CacheLease> {
  const { waitMs = STORE_WAIT_MS, pollMs = STORE_POLL_MS, now = Date.now, sleep = (ms) => sleepFor(ms) } = options;
  const paths = cachePaths(cacheDir);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const startedAt = now();
  for (;;) {
    await mkdir(paths.leases, { recursive: true, mode: 0o700 });
    const leasePath = join(paths.leases, `${treeId}.${process.pid}-${randomBytes(6).toString('hex')}`);
    if (!(await createExclusive(leasePath, `${new Date(now()).toISOString()}\n`))) continue;
    try {
      const marker = await stat(paths.marker).catch(() => null);
      if (marker !== null && now() - marker.mtimeMs > PURGE_MARKER_STALE_MS) {
        await rm(paths.marker, { force: true });
      } else if (marker !== null) {
        await rm(leasePath, { force: true });
        if (now() - startedAt >= waitMs) throw new CacheBusyError(now() - startedAt);
        await sleep(pollMs);
        continue;
      }
      await mkdir(join(cacheDir, treeId), { recursive: true, mode: 0o700 });
      return { cacheDir, treeId, leasePath };
    } catch (error) {
      await rm(leasePath, { force: true });
      throw error;
    }
  }
}

export interface CacheRetentionOptions {
  /** Default `KEEP_CACHED_TREES`. */
  keep?: number;
  /** Trees that are never removed (the current reference). */
  protect?: readonly string[];
  /** Clock (ms since epoch). Default Date.now(). */
  now?: number;
  /** Pause points for tests of the lease and marker protocol. */
  hooks?: { afterMarker?: () => Promise<void>; afterListing?: (leased: readonly string[]) => Promise<void> };
}

export interface CacheRetentionResult {
  /** Tree folders that were deleted. */
  removed: string[];
  warnings: string[];
}

async function listTreeFolders(cacheDir: string): Promise<{ treeId: string; dir: string; lastUsed: number }[]> {
  let entries;
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const found: { treeId: string; dir: string; lastUsed: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !TREE_NAME.test(entry.name)) continue;
    const dir = join(cacheDir, entry.name);
    const info = await stat(dir).catch(() => null);
    if (info !== null) found.push({ treeId: entry.name, dir, lastUsed: info.mtimeMs });
  }
  return found;
}

/**
 * Keeps the cache folders of the newest `keep` trees (by last use), every tree with a live lease
 * and every `protect`ed tree (the current reference); deletes the rest. The marker is taken
 * first, the leases are listed second, folders are renamed to `checks.trash-*` and deleted last
 * (the protocol of `applyExportRetention`). A fresh marker (another retention run) skips the
 * run. Never throws: a failure comes back as a warning.
 */
export async function applyCacheRetention(cacheDir: string, options: CacheRetentionOptions = {}): Promise<CacheRetentionResult> {
  const result: CacheRetentionResult = { removed: [], warnings: [] };
  const now = options.now ?? Date.now();
  const keep = options.keep ?? KEEP_CACHED_TREES;
  const paths = cachePaths(cacheDir);
  let markerTaken = false;
  const trash: string[] = [];
  try {
    if ((await listTreeFolders(cacheDir)).length === 0) return result;
    if (!(await takeMarker(paths.marker, now))) return result;
    markerTaken = true;
    await options.hooks?.afterMarker?.();
    const leased = new Set((await listLiveLeases(paths.leases, now, exportLeasePid)).map(exportLeaseTree));
    await options.hooks?.afterListing?.([...leased].sort());

    const folders = (await listTreeFolders(cacheDir)).sort((a, b) => b.lastUsed - a.lastUsed || (a.treeId < b.treeId ? -1 : 1));
    const kept = new Set<string>(folders.slice(0, keep).map((folder) => folder.treeId));
    for (const id of options.protect ?? []) kept.add(id);
    for (const folder of folders) {
      if (kept.has(folder.treeId) || leased.has(folder.treeId)) continue;
      const target = join(cacheDir, `${CACHE_TRASH_PREFIX}${randomBytes(6).toString('hex')}`);
      try {
        await rename(folder.dir, target);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        throw error;
      }
      trash.push(target);
      result.removed.push(folder.dir);
    }
    result.removed.sort();
  } catch (error) {
    result.warnings.push(`check cache retention failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (markerTaken) await rm(paths.marker, { force: true }).catch(() => undefined);
    for (const dir of trash) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return result;
}

/** Removes what a killed engine leaves: `checks.trash-*` folders and a `checks.purge` marker older than 10 minutes. */
export async function cleanupCacheLeftovers(cacheDir: string, options: { now?: number } = {}): Promise<string[]> {
  const now = options.now ?? Date.now();
  const removed: string[] = [];
  const { marker } = cachePaths(cacheDir);
  const info = await stat(marker).catch(() => null);
  if (info !== null && now - info.mtimeMs > PURGE_MARKER_STALE_MS) {
    await rm(marker, { force: true });
    removed.push(marker);
  }
  let entries;
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return removed.sort();
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(CACHE_TRASH_PREFIX)) continue;
    const dir = join(cacheDir, entry.name);
    await rm(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed.sort();
}
