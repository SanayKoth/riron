import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Riron's persistent per-project object store and the files that guard it. Everything lives under
 * the project's Riron-owned `objectRoot` (`<home>/snapshots/<project>`), never in the repository:
 *
 *   objects/            the store: GIT_OBJECT_DIRECTORY for capture and export (mode 0700)
 *   objects.created     ISO time the store was made (age rule)
 *   objects.lastUsed    its mtime is the time of the latest capture (global budget, LRU order)
 *   objects.leases/     one file per running capture: `<pid>-<random>`
 *   objects.purge       marker, present while a purge runs
 *   objects.trash-*     a store being deleted (left behind only if the engine was killed)
 */
export const STORE_DIR = 'objects';
export const CREATED_FILE = 'objects.created';
export const LAST_USED_FILE = 'objects.lastUsed';
export const LEASES_DIR = 'objects.leases';
export const PURGE_MARKER = 'objects.purge';
export const TRASH_PREFIX = 'objects.trash-';

/** A store older than this is purged after the next export, and rebuilt by the next capture. */
export const STORE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** A lease older than this is ignored (and removed) by a purge: its capture is long gone. */
export const LEASE_MAX_AGE_MS = 60 * 60_000;
/** An `objects.purge` marker older than this is left over from a killed engine. */
export const PURGE_MARKER_STALE_MS = 10 * 60_000;
/** How long a capture waits for a running purge, and how often it looks again. */
export const STORE_WAIT_MS = 30_000;
export const STORE_POLL_MS = 100;

export class StoreBusyError extends Error {
  override readonly name = 'StoreBusyError';
  constructor(root: string, waitedMs: number) {
    super(`Riron's object store at ${root} is being cleared by another Riron process (waited ${Math.round(waitedMs / 1000)} s); try again`);
  }
}

export interface StoreLease {
  /** `<objectRoot>/objects`, to be used as GIT_OBJECT_DIRECTORY. */
  objectDir: string;
  /** The lease file; remove it with `releaseLease` when the capture is done with the store. */
  leasePath: string;
}

export const storePaths = (root: string) => ({
  store: join(root, STORE_DIR),
  created: join(root, CREATED_FILE),
  lastUsed: join(root, LAST_USED_FILE),
  leases: join(root, LEASES_DIR),
  marker: join(root, PURGE_MARKER),
});

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/** Creates `file` exclusively (O_EXCL). False when it already exists. */
export async function createExclusive(file: string, content: string): Promise<boolean> {
  try {
    await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  }
}

export async function releaseLease(leasePath: string | undefined): Promise<void> {
  if (leasePath !== undefined) await rm(leasePath, { force: true });
}

/**
 * Takes a lease on the project's store (making the store if it does not exist) and returns it.
 *
 * Why a purge and a capture can never both proceed: the capture first creates its lease and only
 * then looks for `objects.purge`; a purge first creates `objects.purge` and only then lists the
 * leases. Each side writes its own file before reading the other's, so at least one of them sees
 * the other. If the purge's listing misses the lease, the lease did not exist yet, so the marker
 * did exist when the capture looked, and the capture backs off. If the capture misses the marker,
 * the marker did not exist yet, so the lease existed when the purge listed, and the purge skips.
 *
 * A capture that finds the marker removes its lease, waits and tries again, up to `waitMs`.
 */
export async function acquireStore(
  root: string,
  options: { waitMs?: number; pollMs?: number; now?: () => number } = {},
): Promise<StoreLease> {
  const { waitMs = STORE_WAIT_MS, pollMs = STORE_POLL_MS, now = Date.now } = options;
  const paths = storePaths(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const startedAt = now();
  for (;;) {
    await mkdir(paths.leases, { recursive: true, mode: 0o700 });
    const leasePath = join(paths.leases, `${process.pid}-${randomBytes(6).toString('hex')}`);
    if (!(await createExclusive(leasePath, `${new Date(now()).toISOString()}\n`))) continue; // name clash: pick another
    try {
      const marker = await stat(paths.marker).catch(() => null);
      if (marker !== null && now() - marker.mtimeMs > PURGE_MARKER_STALE_MS) {
        await rm(paths.marker, { force: true }); // a killed engine's marker
      } else if (marker !== null) {
        await rm(leasePath, { force: true });
        if (now() - startedAt >= waitMs) throw new StoreBusyError(root, now() - startedAt);
        await sleep(pollMs);
        continue;
      }
      await ensureStore(root);
      return { objectDir: paths.store, leasePath };
    } catch (error) {
      await rm(leasePath, { force: true });
      throw error;
    }
  }
}

async function ensureStore(root: string): Promise<void> {
  const paths = storePaths(root);
  const existed = (await stat(paths.store).catch(() => null)) !== null;
  await mkdir(paths.store, { recursive: true, mode: 0o700 });
  const stamp = `${new Date().toISOString()}\n`;
  // A store made now starts its 7 days now, even if a killed purge left an old stamp behind.
  if (existed) await createExclusive(paths.created, stamp);
  else await writeFile(paths.created, stamp);
  await writeFile(paths.lastUsed, stamp);
}

export function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH'; // EPERM: the process exists
  }
}

/** The process id in an object-store lease name `<pid>-<random>`. */
const storeLeasePid = (name: string): string | undefined => /^(\d+)-/.exec(name)?.[1];

/**
 * Removes leases in `dir` whose process is gone or that are over an hour old; returns the names of
 * the live ones. `pidOf` reads the process id out of a lease name (Task 6d's export leases use
 * another name shape and share this function).
 */
export async function listLiveLeases(
  dir: string,
  now: number,
  pidOf: (name: string) => string | undefined = storeLeasePid,
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const live: string[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info === null) continue;
    const pid = pidOf(name);
    if (now - info.mtimeMs > LEASE_MAX_AGE_MS || (pid !== undefined && isDead(Number(pid)))) {
      await rm(file, { force: true });
    } else {
      live.push(name);
    }
  }
  return live;
}

/** Takes the purge marker file (O_EXCL). A stale marker (killed engine) is removed and taken over. */
export async function takeMarker(marker: string, now: number): Promise<boolean> {
  const stamp = `${process.pid} ${new Date(now).toISOString()}\n`;
  if (await createExclusive(marker, stamp)) return true;
  const info = await stat(marker).catch(() => null);
  if (info !== null && now - info.mtimeMs <= PURGE_MARKER_STALE_MS) return false; // another purge is running
  await rm(marker, { force: true });
  return createExclusive(marker, stamp);
}

/**
 * - `purged`: the store was renamed away and deleted.
 * - `in-use`: a live capture holds a lease; nothing was touched.
 * - `busy`: another purge is running; nothing was touched.
 * - `absent`: there was no store.
 */
export type PurgeOutcome = 'purged' | 'in-use' | 'busy' | 'absent';

/**
 * Deletes the project's store unless a live capture is using it. See `acquireStore` for why this
 * cannot overlap a capture: the marker is created before the leases are listed. The store is
 * renamed (atomic) before it is deleted, so a capture never sees a half-deleted store.
 */
export async function purgeStore(root: string, options: { now?: number } = {}): Promise<PurgeOutcome> {
  const now = options.now ?? Date.now();
  const paths = storePaths(root);
  if (!(await takeMarker(paths.marker, now))) return 'busy';
  let trash: string | undefined;
  try {
    if ((await listLiveLeases(paths.leases, now)).length > 0) return 'in-use';
    if ((await stat(paths.store).catch(() => null)) === null) {
      await rm(paths.created, { force: true });
      return 'absent';
    }
    trash = join(root, `${TRASH_PREFIX}${randomBytes(6).toString('hex')}`);
    await rename(paths.store, trash);
    await rm(paths.created, { force: true });
    return 'purged';
  } finally {
    await rm(paths.marker, { force: true });
    if (trash !== undefined) await rm(trash, { recursive: true, force: true });
  }
}

/**
 * Removes what a killed engine leaves in a project folder: an `objects.purge` marker older than
 * 10 minutes and any `objects.trash-*` folder. Returns the removed paths, sorted.
 */
export async function cleanupStoreLeftovers(root: string, options: { now?: number } = {}): Promise<string[]> {
  const now = options.now ?? Date.now();
  const removed: string[] = [];
  const marker = await stat(storePaths(root).marker).catch(() => null);
  if (marker !== null && now - marker.mtimeMs > PURGE_MARKER_STALE_MS) {
    await rm(storePaths(root).marker, { force: true });
    removed.push(storePaths(root).marker);
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return removed.sort();
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(TRASH_PREFIX)) continue;
    const dir = join(root, entry.name);
    await rm(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed.sort();
}
