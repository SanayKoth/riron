import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { SNAPSHOTS_DIR, ensureHome, ensureToken, removeEngineInfo, writeEngineInfo } from '../home/index.js';
import { collectPromptContext } from '../handoff/deliver.js';
import { startHookServer } from '../server/index.js';
import type { HookEvent, HookServer } from '../server/index.js';
import { SettleManager } from '../settle/index.js';
import type { Clock, SettleEvent, SettledInfo, WatcherFactory } from '../settle/index.js';
import {
  applyExportRetention,
  captureSnapshot,
  cleanupIncompleteExports,
  disposeSnapshot,
  exportSnapshot,
  recordExportState,
  releaseExport,
  useExport,
} from '../snapshot/index.js';
import type { ExportRetentionOptions, StoreGuardOptions } from '../snapshot/index.js';


export interface WatchOptions {
  /** Riron home. Default: RIRON_HOME or ~/.riron. */
  home?: string;
  quietMs?: number;
  /** One line of output at a time. Default: console.log. */
  log?: (line: string) => void;
  clock?: Clock;
  watcherFactory?: WatcherFactory;
  /** Called after every settled project has been handled (exported, skipped or failed). */
  onSettledHandled?: (outcome: SettledOutcome) => void;
  /** Overrides for the object store's disk guards (tests inject free space and sizes). */
  storeGuard?: StoreGuardOptions;
  /** Overrides for export retention (tests inject free space, sizes and limits). */
  exportRetention?: ExportRetentionOptions;
}

export type SettledOutcome =
  | { status: 'exported'; settled: SettledInfo; treeId: string; destDir: string; warnings: string[] }
  | { status: 'skipped'; settled: SettledInfo; treeId: string; destDir: string; warnings: string[] }
  | { status: 'failed'; settled: SettledInfo; error: string };

export interface WatchEngine {
  readonly home: string;
  readonly port: number;
  readonly server: HookServer;
  /** Resolves when every queued snapshot/export has finished. */
  whenIdle(): Promise<void>;
  /** Closes the server and watchers, removes engine.json. Safe to call twice. */
  close(): Promise<void>;
}

/** `<basename>-<first 8 hex of sha256(absolute root)>`: stable, and unique per path. */
export function projectFolderName(projectRoot: string): string {
  const hash = createHash('sha256').update(projectRoot).digest('hex').slice(0, 8);
  return `${basename(projectRoot)}-${hash}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeEvent(event: HookEvent): string {
  return `event ${event.kind} (${event.hookEventName}) session=${event.sessionId ?? '-'} cwd=${event.cwd ?? '-'}`;
}

function describeSettle(event: SettleEvent): string {
  switch (event.type) {
    case 'settling':
      return `settling ${event.projectRoot}`;
    case 'restarted':
      return `restarted ${event.projectRoot} (${event.reason}${event.path ? `: ${event.path}` : ''})`;
    case 'cancelled':
      return `cancelled ${event.projectRoot}`;
    case 'settled':
      return `settled ${event.projectRoot}`;
  }
}

/** Starts the server, the settle manager and the snapshot/export pipeline. */
export async function startWatch(options: WatchOptions = {}): Promise<WatchEngine> {
  const log = options.log ?? ((line: string) => console.log(line));
  const home = ensureHome(options.home);
  const token = ensureToken(home);
  const snapshotsRoot = join(home, SNAPSHOTS_DIR);

  // Exports run one at a time, in settle order.
  let exportQueue: Promise<void> = Promise.resolve();
  const cleanedProjects = new Set<string>();

  const handleSettled = async (settled: SettledInfo): Promise<SettledOutcome> => {
    const projectDir = join(snapshotsRoot, projectFolderName(settled.projectRoot));
    try {
      if (!cleanedProjects.has(projectDir)) {
        cleanedProjects.add(projectDir);
        const removed = await cleanupIncompleteExports(projectDir);
        for (const path of removed) log(`removed incomplete export ${path}`);
      }
      const snapshot = await captureSnapshot(settled.projectRoot, { objectRoot: projectDir, snapshotsRoot });
      try {
        for (const warning of snapshot.warnings) log(`warning: ${warning}`);
        // The export is leased only while it is made (or found), then retention may judge it.
        const lease = await useExport(projectDir, snapshot.treeId, (dest) => exportSnapshot(snapshot, dest));
        const { exportDir: destDir, created } = lease;
        try {
          await recordExportState(projectDir, { latestSnapshot: snapshot.treeId });
        } finally {
          await releaseExport(lease);
        }
        if (created) log(`exported snapshot ${snapshot.treeId} to ${destDir}`);
        else log(`snapshot ${snapshot.treeId} already exported, skipping: ${destDir}`);
        return created
          ? { status: 'exported', settled, treeId: snapshot.treeId, destDir, warnings: snapshot.warnings }
          : { status: 'skipped', settled, treeId: snapshot.treeId, destDir, warnings: snapshot.warnings };
      } finally {
        for (const warning of (await disposeSnapshot(snapshot, options.storeGuard)).warnings) log(`warning: ${warning}`);
        const retention = await applyExportRetention(projectDir, options.exportRetention);
        for (const path of retention.removed) log(`removed old export ${path}`);
        for (const warning of retention.warnings) log(`warning: ${warning}`);
      }
    } catch (error) {
      // An interrupted export leaves a marker; make the next export re-run the cleanup.
      cleanedProjects.delete(projectDir);
      log(`snapshot/export failed for ${settled.projectRoot}: ${describe(error)}`);
      return { status: 'failed', settled, error: describe(error) };
    }
  };

  const manager = new SettleManager({
    quietMs: options.quietMs,
    clock: options.clock,
    watcherFactory: options.watcherFactory,
    onLog: (message) => log(message),
    onEvent: (event) => {
      log(describeSettle(event));
      if (event.type !== 'settled') return;
      exportQueue = exportQueue.then(async () => {
        const outcome = await handleSettled(event);
        try {
          options.onSettledHandled?.(outcome);
        } catch (error) {
          log(`onSettledHandled failed: ${describe(error)}`);
        }
      });
    },
  });

  const server = await startHookServer({
    token,
    onEvent: (event) => {
      log(describeEvent(event));
      return manager.handle(event);
    },
    onError: (error) => log(`error: ${describe(error)}`),
    // Path B: accepted findings ride along with the next prompt (a local file read).
    promptContext: (event) =>
      event.cwd === undefined
        ? undefined
        : collectPromptContext({ home, cwd: event.cwd, ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }), ...(event.promptId === undefined ? {} : { promptId: event.promptId }), log }),
  });

  try {
    writeEngineInfo(home, { port: server.port, pid: process.pid, startedAt: new Date().toISOString() });
  } catch (error) {
    manager.dispose();
    await server.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    home,
    port: server.port,
    server,
    whenIdle: () => exportQueue,
    close: () => {
      closing ??= (async () => {
        removeEngineInfo(home);
        await server.close();
        manager.dispose();
        await exportQueue;
      })();
      return closing;
    },
  };
}
