import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { LOW_DISK_FLOOR_BYTES, directorySize, formatGb, freeSpaceBytes } from './store-guard.js';
import {
  PURGE_MARKER_STALE_MS,
  STORE_POLL_MS,
  STORE_WAIT_MS,
  createExclusive,
  errorCode,
  listLiveLeases,
  releaseLease,
  takeMarker,
} from './store.js';
import { INCOMPLETE_MARKER } from './types.js';

/**
 * Retention for the export folders of a project: `<home>/snapshots/<project>/<treeId>/`.
 * Snapshot exports and reference exports share these folders, named by git tree id. Beside them
 * the project folder holds (all Riron-owned, none of it in the user's repository):
 *
 *   exports.state.json   `{ latestSnapshot, latestReference }` tree ids that retention never removes
 *   exports.leases/      one file per user of an export: `<treeId>.<pid>-<random>`
 *   exports.purge        marker, present while a retention run deletes exports
 *   exports.trash-*      exports being deleted (left behind only if the engine was killed)
 *
 * "Last used" is the export folder's own mtime (see `touchExport`). Nothing inside an export is
 * ever written, because run copies are cloned from it.
 */
export const EXPORT_STATE_FILE = 'exports.state.json';
export const EXPORT_LEASES_DIR = 'exports.leases';
export const EXPORT_PURGE_MARKER = 'exports.purge';
export const EXPORT_TRASH_PREFIX = 'exports.trash-';

/** Retention keeps at most this many exports per project (protected ones count). */
export const KEEP_EXPORTS = 10;
/** ... and at most this many bytes of exports per project, whichever keeps fewer. */
export const MAX_EXPORT_BYTES_PER_PROJECT = 1024 ** 3;

/** A complete export folder is named by a git tree id: 40 hex (SHA-1) or 64 hex (SHA-256). */
const EXPORT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class ExportBusyError extends Error {
  override readonly name = 'ExportBusyError';
  constructor(waitedMs: number) {
    super(`Riron is clearing old exports for this project (waited ${Math.round(waitedMs / 1000)} s); try again`);
  }
}

export const exportPaths = (projectDir: string) => ({
  state: join(projectDir, EXPORT_STATE_FILE),
  leases: join(projectDir, EXPORT_LEASES_DIR),
  marker: join(projectDir, EXPORT_PURGE_MARKER),
});

/** The process id in an export lease name `<treeId>.<pid>-<random>`. */
export const exportLeasePid = (name: string): string | undefined => /\.(\d+)-[0-9a-f]+$/.exec(name)?.[1];
export const exportLeaseTree = (name: string): string => name.slice(0, Math.max(0, name.indexOf('.')));

/* ---------------------------------------------------------------------------------------------
 * The user side: leases
 * ------------------------------------------------------------------------------------------- */

export interface ExportLease {
  /** `<projectDir>/<treeId>`; it may not exist yet (see `useExport`). */
  exportDir: string;
  /** The lease file; remove it with `releaseExport` when done with the export. */
  leasePath: string;
}

/** Smallest `RIRON_LEASE_HEARTBEAT_MS` accepted (a test hook): smaller whole numbers become this. */
export const MIN_HEARTBEAT_OVERRIDE_MS = 1000;

/**
 * Reads the `RIRON_LEASE_HEARTBEAT_MS` test hook. A whole number of 1,000 or more is used as it is;
 * a smaller positive whole number becomes 1,000 ms (so a typo cannot make the heartbeat spin);
 * anything else (unset, not a number, zero, negative, fractional) is ignored: the default 5 minutes.
 */
export function heartbeatIntervalFromEnv(raw: string | undefined): number | undefined {
  const ms = Number(raw);
  if (raw === undefined || raw.trim() === '' || !Number.isInteger(ms) || ms <= 0) return undefined;
  return Math.max(ms, MIN_HEARTBEAT_OVERRIDE_MS);
}

export interface AcquireExportOptions {
  /** How long to wait for a running retention. Default 30 s. */
  waitMs?: number;
  /** How often to look again. Default 100 ms. */
  pollMs?: number;
  /** Clock (ms since epoch). Default Date.now. */
  now?: () => number;
  /** Wait function, for tests that control the waiting. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export const releaseExport = (lease: Pick<ExportLease, 'leasePath'> | undefined): Promise<void> => releaseLease(lease?.leasePath);

/**
 * Takes a lease on the export `<projectDir>/<treeId>` and returns it. The export itself may or
 * may not exist; `useExport` creates it when it does not.
 *
 * Why retention can never delete an export from under a user, and why both sides are needed:
 * each side writes its own file before it reads the other side's file. The user writes its
 * lease, then looks for `exports.purge`; retention writes `exports.purge`, then lists the leases.
 * So at least one of them sees the other:
 *   - if the user's marker check came before retention created the marker, retention's lease
 *     listing (which comes later still) sees the lease and keeps that export;
 *   - if retention's marker already existed when the user checked, the user removes its lease and
 *     waits, and only goes on after retention has finished. It then finds the export either still
 *     there (reuse it) or gone (create it again, as for any export that does not exist).
 * A lease alone is not enough: retention could list the leases, find none, and only then rename
 * the export, while a user creates its lease and confirms that the export exists in the gap
 * between the two. That user would lose its export in the middle of an inspection.
 *
 * A stale marker (older than 10 minutes, from a killed engine) is removed. After `waitMs` the
 * wait ends with an `ExportBusyError`.
 */
export async function acquireExport(projectDir: string, treeId: string, options: AcquireExportOptions = {}): Promise<ExportLease> {
  const { waitMs = STORE_WAIT_MS, pollMs = STORE_POLL_MS, now = Date.now, sleep = (ms) => sleepFor(ms) } = options;
  const paths = exportPaths(projectDir);
  await mkdir(projectDir, { recursive: true, mode: 0o700 });
  const startedAt = now();
  for (;;) {
    await mkdir(paths.leases, { recursive: true, mode: 0o700 });
    const leasePath = join(paths.leases, `${treeId}.${process.pid}-${randomBytes(6).toString('hex')}`);
    if (!(await createExclusive(leasePath, `${new Date(now()).toISOString()}\n`))) continue; // name clash: pick another
    try {
      const marker = await stat(paths.marker).catch(() => null);
      if (marker !== null && now() - marker.mtimeMs > PURGE_MARKER_STALE_MS) {
        await rm(paths.marker, { force: true }); // a killed engine's marker
      } else if (marker !== null) {
        await rm(leasePath, { force: true });
        if (now() - startedAt >= waitMs) throw new ExportBusyError(now() - startedAt);
        await sleep(pollMs);
        continue;
      }
      return { exportDir: join(projectDir, treeId), leasePath };
    } catch (error) {
      await rm(leasePath, { force: true });
      throw error;
    }
  }
}

/**
 * A lease older than `LEASE_MAX_AGE_MS` (1 hour) is not live, even if its process is. A holder that
 * may run longer than that (an inspection, a `run` session) refreshes its lease files this often,
 * which is at most a quarter of the limit.
 */
export const LEASE_HEARTBEAT_MS = 5 * 60_000;

export interface LeaseHeartbeatOptions {
  /** Refresh interval. Default `LEASE_HEARTBEAT_MS`. */
  intervalMs?: number;
  /** Clock for the refreshed mtime (ms since epoch). Default Date.now. */
  now?: () => number;
  /** Called once with the reason when a lease file cannot be refreshed. Default: console.error. */
  log?: (message: string) => void;
  /** Called after each successful refresh (for tests). */
  onBeat?: (leasePath: string) => void;
}

export interface LeaseHeartbeat {
  /** Starts refreshing one more lease file (for example the reference lease, taken later). */
  add(leasePath: string): void;
  /** Stops the timer. Safe to call twice. */
  stop(): void;
}

let runningHeartbeats = 0;
/** How many heartbeats have been started and not stopped (tests check that none is left running). */
export const activeLeaseHeartbeats = (): number => runningHeartbeats;

/**
 * Refreshes the mtime of the given lease files every `intervalMs` until stopped, so a live holder's
 * lease never ages past `LEASE_MAX_AGE_MS`. The timer is `unref`'d: it never keeps the process
 * alive. A file that cannot be refreshed (for example it is gone) is reported once through `log`
 * and then skipped; nothing is thrown. Stop it in the same `finally` that releases the leases.
 */
export function startLeaseHeartbeat(leasePaths: readonly string[], options: LeaseHeartbeatOptions = {}): LeaseHeartbeat {
  const { intervalMs = LEASE_HEARTBEAT_MS, now = Date.now, log = (message: string) => console.error(message), onBeat } = options;
  const paths = new Set(leasePaths);
  const failed = new Set<string>();
  let stopped = false;
  let beating = false;
  runningHeartbeats += 1;
  const beat = async (): Promise<void> => {
    if (beating) return;
    beating = true;
    try {
      for (const path of paths) {
        if (stopped) return;
        if (failed.has(path)) continue;
        try {
          const when = new Date(now());
          await utimes(path, when, when);
          onBeat?.(path);
        } catch (error) {
          failed.add(path);
          log(`could not refresh the export lease ${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      beating = false;
    }
  };
  const timer = setInterval(() => void beat(), intervalMs);
  timer.unref();
  return {
    add: (path) => void paths.add(path),
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      runningHeartbeats -= 1;
    },
  };
}

/** Sets the export folder's mtime (its "last used" time). Never touches anything inside it. */
export async function touchExport(exportDir: string, now: number = Date.now()): Promise<void> {
  const when = new Date(now);
  await utimes(exportDir, when, when).catch((error: unknown) => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
}

/** Prefix of the folders exports are built in before they are renamed to their final name. */
export const EXPORT_TMP_PREFIX = '.export-tmp-';
/** `.export-tmp-<treeId>-<random>`: the tree id is in the name so cleanup can find the lease. */
export const exportTmpTree = (name: string): string | undefined =>
  new RegExp(`^${EXPORT_TMP_PREFIX.replace('.', '\\.')}([0-9a-f]{40}|[0-9a-f]{64})-`).exec(name)?.[1];

export class ExportBuildingError extends Error {
  override readonly name = 'ExportBuildingError';
  constructor(treeId: string, waitedMs: number) {
    super(`an incomplete export of ${treeId} is held by another Riron process (waited ${Math.round(waitedMs / 1000)} s); try again`);
  }
}

/**
 * Leases the export of `treeId`, makes sure it exists and is complete, and marks it as just used.
 * Release the lease with `releaseExport` when done; if anything throws the lease is released here.
 *
 * An export is built under the lease in a temporary folder next to it,
 * `<projectDir>/.export-tmp-<treeId>-<random>`, by `create(tempDir)`, and then renamed to
 * `<projectDir>/<treeId>` (same folder, so the rename is atomic). A folder under the final name is
 * therefore complete by construction, and a second user of the same tree id never sees a half-built
 * export. If two users build at once, the rename of the second fails because the target exists
 * (`EEXIST`/`ENOTEMPTY`): it deletes its temp folder and uses the existing export (`created` false).
 *
 * "Exists" means complete: a folder under the final name that still has `.riron-incomplete` (left
 * by older code) counts as missing. It is removed and rebuilt, unless another live lease holds that
 * tree id. Then this user waits (up to `waitMs`) for it to go away or complete, and decides again.
 * Two users that both find such a leftover would wait for each other, so the one whose lease name
 * sorts first removes it and the others wait. An incomplete export is never used.
 */
export async function useExport(
  projectDir: string,
  treeId: string,
  create: (tempDir: string) => Promise<unknown>,
  options: AcquireExportOptions = {},
): Promise<ExportLease & { created: boolean }> {
  const { waitMs = STORE_WAIT_MS, pollMs = STORE_POLL_MS, now = Date.now, sleep = (ms) => sleepFor(ms) } = options;
  const lease = await acquireExport(projectDir, treeId, options);
  const leases = exportPaths(projectDir).leases;
  const startedAt = now();
  try {
    let created = false;
    for (;;) {
      const dir = lease.exportDir;
      const info = await stat(dir).catch(() => null);
      if (info !== null) {
        if ((await lstat(join(dir, INCOMPLETE_MARKER)).catch(() => null)) === null) break; // complete: use it
        const mine = lease.leasePath.slice(leases.length + 1);
        const others = (await listLiveLeases(leases, now(), exportLeasePid)).filter((name) => exportLeaseTree(name) === treeId && name !== mine);
        if (others.some((name) => name < mine)) {
          if (now() - startedAt >= waitMs) throw new ExportBuildingError(treeId, now() - startedAt);
          await sleep(pollMs); // another user is deciding what to do with it
          continue;
        }
        await rm(dir, { recursive: true, force: true }); // a leftover nobody is building: rebuild below
      }
      const temp = join(projectDir, `${EXPORT_TMP_PREFIX}${treeId}-${randomBytes(6).toString('hex')}`);
      try {
        await create(temp);
      } catch (error) {
        await rm(temp, { recursive: true, force: true });
        throw error;
      }
      try {
        await rename(temp, dir);
        created = true;
      } catch (error) {
        await rm(temp, { recursive: true, force: true });
        const code = errorCode(error);
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
        continue; // someone else published it first: look again; it is complete unless it is a leftover
      }
      break;
    }
    await touchExport(lease.exportDir);
    return { ...lease, created };
  } catch (error) {
    await releaseExport(lease);
    throw error;
  }
}

/* ---------------------------------------------------------------------------------------------
 * exports.state.json
 * ------------------------------------------------------------------------------------------- */

export interface ExportState {
  /** Tree id of the newest snapshot export. */
  latestSnapshot?: string;
  /** Tree id of the current reference export. */
  latestReference?: string;
}

export async function readExportState(projectDir: string): Promise<ExportState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(exportPaths(projectDir).state, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const { latestSnapshot, latestReference } = parsed as Record<string, unknown>;
    return {
      ...(typeof latestSnapshot === 'string' ? { latestSnapshot } : {}),
      ...(typeof latestReference === 'string' ? { latestReference } : {}),
    };
  } catch {
    return {}; // missing or unreadable: nothing is protected by it
  }
}

/** Records the newest snapshot or the current reference. Atomic: temp file, then rename. */
export async function recordExportState(projectDir: string, update: ExportState): Promise<void> {
  const file = exportPaths(projectDir).state;
  const next = { ...(await readExportState(projectDir)), ...update };
  await mkdir(projectDir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

/* ---------------------------------------------------------------------------------------------
 * The retention side
 * ------------------------------------------------------------------------------------------- */

export interface ExportRetentionHooks {
  /** Called once retention holds the marker, before it lists the leases. */
  afterMarker?: () => Promise<void>;
  /** Called after the lease listing, before anything is renamed. `leased` are the tree ids with a live lease. */
  afterListing?: (leased: readonly string[]) => Promise<void>;
}

export interface ExportRetentionOptions {
  /** Clock for lease and marker ages (ms since epoch). Default Date.now(). */
  now?: number;
  /** Default `KEEP_EXPORTS`. */
  keepExports?: number;
  /** Default `MAX_EXPORT_BYTES_PER_PROJECT`. */
  maxBytes?: number;
  /** Default the low-disk floor of the object store (5 GB). */
  lowDiskFloorBytes?: number;
  /** Free bytes on the volume holding `path`. Default `statfs`. */
  freeSpaceBytes?: (path: string) => Promise<number>;
  /** Size of one export folder. Default: the sum of its file sizes. */
  exportSize?: (exportDir: string) => Promise<number>;
  /** Pause points for tests of the lease and marker protocol. */
  hooks?: ExportRetentionHooks;
}

export interface ExportRetentionResult {
  /** Export folders that were deleted. */
  removed: string[];
  /** Things the user should hear about (low disk). A removal itself is not a warning. */
  warnings: string[];
}

interface ExportEntry {
  treeId: string;
  dir: string;
  lastUsed: number;
  size: number;
}

/** Complete export folders directly under `projectDir`; symlinks, incomplete exports and everything else are skipped. */
async function listExports(projectDir: string): Promise<{ treeId: string; dir: string; lastUsed: number }[]> {
  let entries;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const found: { treeId: string; dir: string; lastUsed: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !EXPORT_NAME.test(entry.name)) continue;
    const dir = join(projectDir, entry.name);
    const [info, incomplete] = await Promise.all([stat(dir).catch(() => null), lstat(join(dir, INCOMPLETE_MARKER)).catch(() => null)]);
    if (info === null || incomplete !== null) continue;
    found.push({ treeId: entry.name, dir, lastUsed: info.mtimeMs });
  }
  return found;
}

/**
 * Applies the retention rule to the project folder `projectDir`:
 * 1. protected exports first: those with a live lease, the newest snapshot export and the current
 *    reference export (from `exports.state.json`);
 * 2. the others newest first by last use; keep one while fewer than `keepExports` are kept and
 *    the kept bytes plus its size fit in `maxBytes`; stop at the first that does not fit (strict
 *    recency, never skip to an older, smaller one);
 * 3. delete the rest. Protected exports count toward both totals.
 * Below the low-disk floor only the protected exports are kept.
 *
 * Deleting follows the lease protocol described at `acquireExport`: marker, then lease listing,
 * then rename to `exports.trash-*`, then remove the marker, then delete the trash. A fresh marker
 * (another retention run) skips the whole run. Never throws: a failure comes back as a warning.
 */
export async function applyExportRetention(projectDir: string, options: ExportRetentionOptions = {}): Promise<ExportRetentionResult> {
  const result: ExportRetentionResult = { removed: [], warnings: [] };
  const now = options.now ?? Date.now();
  const keepExports = options.keepExports ?? KEEP_EXPORTS;
  const maxBytes = options.maxBytes ?? MAX_EXPORT_BYTES_PER_PROJECT;
  const sizeOf = options.exportSize ?? directorySize;
  const paths = exportPaths(projectDir);
  let markerTaken = false;
  const trash: string[] = [];
  try {
    const first = await listExports(projectDir);
    if (first.length === 0) return result;

    let lowDisk: string | undefined;
    const free = await (options.freeSpaceBytes ?? freeSpaceBytes)(projectDir);
    if (free < (options.lowDiskFloorBytes ?? LOW_DISK_FLOOR_BYTES)) lowDisk = `low disk space (${formatGb(free)} GB free)`;

    // Sizes are measured before the marker, so users are held up as briefly as possible.
    const sizes = new Map<string, number>();
    for (const entry of first) sizes.set(entry.treeId, await sizeOf(entry.dir));

    if (!(await takeMarker(paths.marker, now))) {
      if (lowDisk !== undefined) result.warnings.push(`${lowDisk}: another Riron process is clearing exports for this project; nothing was removed here`);
      return result;
    }
    markerTaken = true;
    await options.hooks?.afterMarker?.();

    // The marker is on disk: from here on every user either sees it or is seen by this listing.
    const leased = new Set((await listLiveLeases(paths.leases, now, exportLeasePid)).map(exportLeaseTree));
    await options.hooks?.afterListing?.([...leased].sort());

    const state = await readExportState(projectDir);
    const protectedIds = new Set<string>(leased);
    if (state.latestSnapshot !== undefined) protectedIds.add(state.latestSnapshot);
    if (state.latestReference !== undefined) protectedIds.add(state.latestReference);

    const exports: ExportEntry[] = [];
    for (const entry of await listExports(projectDir)) {
      exports.push({ ...entry, size: sizes.get(entry.treeId) ?? (await sizeOf(entry.dir)) });
    }
    const keep = new Set<string>();
    let keptCount = 0;
    let keptBytes = 0;
    for (const entry of exports) {
      if (!protectedIds.has(entry.treeId)) continue;
      keep.add(entry.treeId);
      keptCount += 1;
      keptBytes += entry.size;
    }
    if (lowDisk === undefined) {
      const others = exports
        .filter((entry) => !keep.has(entry.treeId))
        .sort((a, b) => b.lastUsed - a.lastUsed || (a.treeId < b.treeId ? -1 : 1));
      for (const entry of others) {
        if (keptCount >= keepExports || keptBytes + entry.size > maxBytes) break; // strict recency
        keep.add(entry.treeId);
        keptCount += 1;
        keptBytes += entry.size;
      }
    }

    // Only exports without a live lease are renamed; a leased one is always in `keep`.
    for (const entry of exports) {
      if (keep.has(entry.treeId) || leased.has(entry.treeId)) continue;
      const target = join(projectDir, `${EXPORT_TRASH_PREFIX}${randomBytes(6).toString('hex')}`);
      try {
        await rename(entry.dir, target);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        throw error;
      }
      trash.push(target);
      result.removed.push(entry.dir);
    }
    result.removed.sort();

    if (lowDisk !== undefined) {
      result.warnings.push(
        result.removed.length > 0
          ? `${lowDisk}: kept only the exports in use and the newest snapshot and reference for this project`
          : `${lowDisk}: no exports could be removed for this project (all are in use or the newest snapshot and reference)`,
      );
    }
  } catch (error) {
    result.warnings.push(`export retention failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (markerTaken) await rm(paths.marker, { force: true }).catch(() => undefined);
    for (const dir of trash) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return result;
}

/**
 * Removes what a killed engine leaves in a project folder: `exports.trash-*` folders and an
 * `exports.purge` marker older than 10 minutes. Returns the removed paths, sorted.
 */
export async function cleanupExportLeftovers(projectDir: string, options: { now?: number } = {}): Promise<string[]> {
  const now = options.now ?? Date.now();
  const removed: string[] = [];
  const { marker } = exportPaths(projectDir);
  const info = await stat(marker).catch(() => null);
  if (info !== null && now - info.mtimeMs > PURGE_MARKER_STALE_MS) {
    await rm(marker, { force: true });
    removed.push(marker);
  }
  let entries;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return removed.sort();
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(EXPORT_TRASH_PREFIX)) continue;
    const dir = join(projectDir, entry.name);
    await rm(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed.sort();
}
