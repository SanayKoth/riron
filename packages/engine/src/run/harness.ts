import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { buildRunEnv } from './env.js';
import { LogBuffer } from './log-buffer.js';
import { TreeTracker, killTree, listProcesses } from './process.js';
import { resolveRecipe, validateRecipe } from './recipe.js';
import type { Recipe, ResolvedRecipe } from './recipe.js';
import { writeRunRecord } from './reaper.js';
import { DepsMissingError, prepareRunWorkspace, removeRunWorkspace } from './workspace.js';
import type { RunWorkspace } from './workspace.js';

export type StartStatus =
  | 'ready'
  | 'exited'
  | 'start-timeout'
  | 'memory-limit'
  | 'time-limit'
  | 'deps-missing'
  | 'spawn-error';

export interface StartResult {
  status: StartStatus;
  url?: string;
  port: number;
  runId: string;
  /** Last lines of the combined stdout/stderr (for `spawn-error` and `deps-missing`, the reason). */
  logTail: string;
  warnings: string[];
  /** Milliseconds from the start of startApp until ready or failure. */
  startMs: number;
  /** For `exited`. */
  exitCode?: number | null;
  signal?: string | null;
}

export type EndReason =
  | { kind: 'exited'; code: number | null; signal: string | null }
  | { kind: 'memory-limit'; rssMb: number }
  | { kind: 'time-limit' }
  | { kind: 'start-timeout' }
  | { kind: 'stopped' };

export interface EndInfo {
  reason: EndReason;
  /** Pids still alive after the tree kill (normally empty). */
  leftoverPids: number[];
  warnings: string[];
}

export interface AppHandle {
  result: StartResult;
  runId: string;
  runDir: string;
  appRoot: string;
  /** Pid of the app's main process; 0 if it never started. */
  pid: number;
  /** Resolves, never rejects, once the app has ended for any reason and the run is cleaned up. */
  ended: Promise<EndInfo>;
  /** The whole (capped) log so far. */
  getLog(): string;
  /** Kills the process tree and deletes the run folder. Safe to call more than once. */
  stop(): Promise<EndInfo>;
}

export interface StartAppOptions {
  home: string;
  exportDir: string;
  projectRoot: string;
  recipe: Recipe;
  /** Environment PATH is taken from. Default: process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Aborting during startup stops the run (reported as `exited`). */
  signal?: AbortSignal;
}

const HTTP_POLL_MS = 250;
const HTTP_REQUEST_TIMEOUT_MS = 2000;
const MEMORY_POLL_MS = 1000;
const LOG_FLUSH_MS = 1000;
const EXIT_DRAIN_MS = 300;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

/** Listens on 127.0.0.1:0, reads the port, closes. */
export function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolvePort(port) : reject(new Error('could not pick a port'))));
    });
  });
}

/** True if anything answers HTTP at the URL (any status). */
function probeHttp(port: number, path: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET', agent: false, headers: { connection: 'close' } },
      (res) => {
        res.resume();
        resolveProbe(true);
        req.destroy();
      },
    );
    req.setTimeout(HTTP_REQUEST_TIMEOUT_MS, () => req.destroy());
    req.on('error', () => resolveProbe(false));
    req.end();
  });
}

function failedResult(
  status: StartStatus,
  runId: string,
  port: number,
  startedAt: number,
  logTail: string,
  warnings: string[],
): StartResult {
  return { status, port, runId, logTail, warnings, startMs: Math.round(performance.now() - startedAt) };
}

function endedHandle(result: StartResult, reason: EndReason, workspace?: RunWorkspace): AppHandle {
  const info: EndInfo = { reason, leftoverPids: [], warnings: [] };
  return {
    result,
    runId: result.runId,
    runDir: workspace?.runDir ?? '',
    appRoot: workspace?.appRoot ?? '',
    pid: 0,
    ended: Promise.resolve(info),
    getLog: () => result.logTail,
    stop: () => Promise.resolve(info),
  };
}

/**
 * Starts the app in a fresh copy of the export and resolves once it is ready or has failed.
 * A failed start is already cleaned up. On `ready`, call `handle.stop()` when done.
 */
export async function startApp(options: StartAppOptions): Promise<AppHandle> {
  const first = await startAttempt(options);
  if (first.result.status === 'exited' && /EADDRINUSE/.test(first.result.logTail) && options.signal?.aborted !== true) {
    const second = await startAttempt(options);
    second.result.warnings.push('the first start failed with EADDRINUSE; retried once on another port');
    return second;
  }
  return first;
}

async function startAttempt(options: StartAppOptions): Promise<AppHandle> {
  const startedAt = performance.now();
  const home = resolve(options.home);
  const recipe: ResolvedRecipe = resolveRecipe(validateRecipe(options.recipe));
  const baseEnv = options.baseEnv ?? process.env;
  const port = await pickFreePort();

  let workspace: RunWorkspace;
  try {
    workspace = await prepareRunWorkspace({ home, exportDir: options.exportDir, projectRoot: options.projectRoot });
  } catch (error) {
    if (error instanceof DepsMissingError) {
      return endedHandle(failedResult('deps-missing', error.runId, port, startedAt, error.message, []), {
        kind: 'stopped',
      });
    }
    throw error;
  }
  const { runId, runDir, appRoot, warnings } = workspace;
  const cleanupWorkspace = () => removeRunWorkspace(home, runDir);

  const log = new LogBuffer();
  let logDirty = false;
  const flushLog = (): void => {
    if (!logDirty) return;
    logDirty = false;
    try {
      writeFileSync(join(runDir, 'app.log'), log.toString());
    } catch {
      /* the run folder may already be gone */
    }
  };

  const fail = async (status: StartStatus, message: string): Promise<AppHandle> => {
    await cleanupWorkspace();
    return endedHandle(failedResult(status, runId, port, startedAt, message, warnings), { kind: 'stopped' }, workspace);
  };

  let child: ChildProcess;
  let env: Record<string, string>;
  try {
    env = buildRunEnv({ base: baseEnv, runDir, port, recipe, appRoot });
    const cwd = resolve(appRoot, recipe.cwd);
    child = spawn(recipe.command[0] as string, recipe.command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return fail('spawn-error', `could not start ${recipe.command[0]}: ${(error as Error).message}`);
  }

  // spawn failures (ENOENT, bad cwd) arrive as an 'error' event with no pid.
  const spawnError = await new Promise<Error | null>((resolveSpawn) => {
    if (child.pid !== undefined) {
      resolveSpawn(null);
      return;
    }
    child.once('error', (error) => resolveSpawn(error));
  });
  if (spawnError !== null || child.pid === undefined) {
    return fail('spawn-error', `could not start ${recipe.command[0]}: ${spawnError?.message ?? 'unknown error'}`);
  }
  child.on('error', () => undefined); // later errors (e.g. a failed kill) are not fatal
  const pid = child.pid;
  const tracker = new TreeTracker(pid, pid);

  try {
    writeRunRecord(runDir, {
      pid,
      pgid: pid,
      port,
      startedAt: new Date().toISOString(),
      command: recipe.command,
      ownerPid: process.pid,
    });
  } catch (error) {
    // Without the record the reaper could not find this run, so do not continue.
    await killTree({ tracker }).catch(() => undefined);
    return fail('spawn-error', `could not write run.json: ${(error as Error).message}`);
  }

  // ---- output capture and log readiness ----
  const logRegex = recipe.ready.kind === 'log' ? new RegExp(recipe.ready.pattern) : null;
  let combined = '';
  let logReady: () => void = () => undefined;
  const logReadyPromise = new Promise<void>((resolveReady) => {
    logReady = resolveReady;
  });
  let outputOpen = 2;
  let drained: () => void = () => undefined;
  const drainedPromise = new Promise<void>((resolveDrained) => {
    drained = resolveDrained;
  });
  const onData = (chunk: Buffer): void => {
    log.append(chunk);
    logDirty = true;
    if (logRegex !== null && combined.length < 2 * 1024 * 1024) {
      combined += chunk.toString('utf8');
      if (logRegex.test(combined)) logReady();
    }
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', onData);
    stream?.on('error', () => undefined);
    stream?.on('end', () => {
      if (--outputOpen === 0) drained();
    });
  }
  const flushTimer = setInterval(flushLog, LOG_FLUSH_MS);

  // ---- end of life ----
  let finished = false;
  let endReason: EndReason | null = null;
  let resolveEnd: (info: EndInfo) => void = () => undefined;
  const ended = new Promise<EndInfo>((resolveEndPromise) => {
    resolveEnd = resolveEndPromise;
  });
  let signalEnd: (reason: EndReason) => void = () => undefined;
  const endSignal = new Promise<EndReason>((resolveSignal) => {
    signalEnd = resolveSignal;
  });
  const timers: NodeJS.Timeout[] = [flushTimer];

  const finish = (reason: EndReason): Promise<EndInfo> => {
    if (!finished) {
      finished = true;
      endReason = reason;
      signalEnd(reason);
      void (async () => {
        for (const timer of timers) clearInterval(timer);
        const extraWarnings: string[] = [];
        let leftoverPids: number[] = [];
        try {
          const killed = await killTree({ tracker });
          leftoverPids = killed.remaining;
          extraWarnings.push(...killed.warnings);
        } catch (error) {
          extraWarnings.push(`killing the process tree failed: ${(error as Error).message}`);
        }
        flushLog();
        child.stdout?.destroy();
        child.stderr?.destroy();
        try {
          await cleanupWorkspace();
        } catch (error) {
          extraWarnings.push(`removing the run folder failed: ${(error as Error).message}`);
        }
        resolveEnd({ reason, leftoverPids, warnings: extraWarnings });
      })();
    }
    return ended;
  };

  child.once('exit', (code, signal) => {
    // Give the output pipes a moment to deliver what the app printed just before exiting.
    void Promise.race([drainedPromise, sleep(EXIT_DRAIN_MS)]).then(() => finish({ kind: 'exited', code, signal }));
  });

  // ---- limits ----
  let polling = false;
  const poll = async (): Promise<void> => {
    if (polling || finished) return;
    polling = true;
    try {
      const rssKb = tracker.observe(await listProcesses());
      const rssMb = rssKb / 1024;
      if (rssMb > recipe.memoryLimitMb) void finish({ kind: 'memory-limit', rssMb: Math.round(rssMb) });
    } catch {
      /* a failed ps call is retried at the next poll */
    } finally {
      polling = false;
    }
  };
  timers.push(setInterval(() => void poll(), MEMORY_POLL_MS));
  const maxRunTimer = setTimeout(() => void finish({ kind: 'time-limit' }), recipe.maxRunMs);
  const onAbort = (): void => void finish({ kind: 'stopped' });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  ended.then(() => {
    clearTimeout(maxRunTimer);
    options.signal?.removeEventListener('abort', onAbort);
  });

  // ---- readiness ----
  const stopPolling = new AbortController();
  const readyPromise: Promise<void> =
    recipe.ready.kind === 'log'
      ? logReadyPromise
      : (async () => {
          const path = recipe.ready.kind === 'http' ? (recipe.ready.path ?? '/') : '/';
          while (!stopPolling.signal.aborted) {
            if (await probeHttp(port, path)) return;
            await sleep(HTTP_POLL_MS);
          }
          await new Promise<void>(() => undefined); // aborted: never "ready"
        })();
  let startTimer: NodeJS.Timeout | undefined;
  const startTimeout = new Promise<'timeout'>((resolveTimeout) => {
    startTimer = setTimeout(() => resolveTimeout('timeout'), recipe.startTimeoutMs);
  });
  const outcome = await Promise.race([
    readyPromise.then(() => 'ready' as const),
    endSignal.then(() => 'ended' as const),
    startTimeout,
  ]);
  stopPolling.abort();
  clearTimeout(startTimer);

  const handleFor = (result: StartResult): AppHandle => ({
    result,
    runId,
    runDir,
    appRoot,
    pid,
    ended,
    getLog: () => log.toString(),
    stop: () => finish({ kind: 'stopped' }),
  });
  const build = (status: StartStatus, extra: Partial<StartResult> = {}): StartResult => ({
    ...failedResult(status, runId, port, startedAt, log.tailText(), warnings),
    ...extra,
  });

  if (outcome === 'ready' && !finished) {
    // One sample now, so a grandchild that daemonizes right after start is already known.
    void poll();
    flushLog();
    return handleFor(build('ready', { url: `http://127.0.0.1:${port}` }));
  }

  if (outcome === 'timeout') await finish({ kind: 'start-timeout' });
  else await ended;
  const reason = (endReason ?? { kind: 'stopped' }) as EndReason;
  switch (reason.kind) {
    case 'start-timeout':
      return handleFor(build('start-timeout'));
    case 'memory-limit':
      return handleFor(build('memory-limit'));
    case 'time-limit':
      return handleFor(build('time-limit'));
    case 'exited':
      return handleFor(build('exited', { exitCode: reason.code, signal: reason.signal }));
    case 'stopped':
      warnings.push('stopped by the caller before the app was ready');
      return handleFor(build('exited', { exitCode: null, signal: 'SIGTERM' }));
  }
}
