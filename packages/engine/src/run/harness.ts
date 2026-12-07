import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { awakeTimer } from './awake-timer.js';
import type { AwakeTimer, AwakeTimerOptions } from './awake-timer.js';
import { buildRunEnv } from './env.js';
import { LogBuffer } from './log-buffer.js';
import { TreeTracker, killTree, listListeningPorts, listProcesses } from './process.js';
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
  | 'spawn-error'
  | 'could-not-verify';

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
  /** Why a run failed or could not be verified, in words for the developer. */
  reason?: string;
  /** TCP ports the app's process tree listened on when this result was produced. */
  listeningPorts: number[];
  /** Time the machine was suspended (asleep) while the app started; only present when above 0. It is not counted against the start timeout. */
  suspendedMs?: number;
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
  /** Time the machine was suspended (asleep) while the app ran; only present when above 0. It is not counted against `maxRunMs`. */
  suspendedMs?: number;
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
  /** Test hooks for the clock behind the start timeout and the run's time limit (see `awakeTimer`). */
  clock?: AwakeTimerOptions;
}

const HTTP_POLL_MS = 250;
const LOG_POLL_MS = 500;
/** How long the tree may listen only on other ports before the run counts as unverifiable. */
const FOREIGN_PORT_MS = 3000;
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
  return { status, port, runId, logTail, warnings, startMs: Math.round(performance.now() - startedAt), listeningPorts: [] };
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
  if (first.result.status !== 'exited' || !/EADDRINUSE/.test(first.result.logTail)) return first;
  if (markIgnoredPort(first)) return first;
  if (options.signal?.aborted === true) return first;
  const second = await startAttempt(options);
  second.result.warnings.push('the first start failed with EADDRINUSE; retried once on another port');
  if (second.result.status === 'exited' && /EADDRINUSE/.test(second.result.logTail)) markIgnoredPort(second);
  return second;
}

/** The port named in an `EADDRINUSE ... :<port>` message, or null if the log gives none. */
function addressInUsePort(text: string): number | null {
  const match = /EADDRINUSE[^\n]*?:(\d+)/.exec(text);
  return match === null ? null : Number(match[1]);
}

/**
 * An EADDRINUSE for a port other than the assigned one means the app ignores $PORT. Marks the
 * result `could-not-verify` and returns true; retrying would hit the same port again.
 */
function markIgnoredPort(handle: AppHandle): boolean {
  const { result } = handle;
  const inUse = addressInUsePort(result.logTail);
  if (inUse === null || inUse === result.port) return false;
  result.status = 'could-not-verify';
  result.reason = `port ${inUse} is already in use (another copy of the app, or your own dev server), and the app ignores $PORT`;
  return true;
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
  let logMatched = false;
  let outputOpen = 2;
  let drained: () => void = () => undefined;
  const drainedPromise = new Promise<void>((resolveDrained) => {
    drained = resolveDrained;
  });
  const onData = (chunk: Buffer): void => {
    log.append(chunk);
    logDirty = true;
    if (logRegex !== null && !logMatched && combined.length < 2 * 1024 * 1024) {
      combined += chunk.toString('utf8');
      if (logRegex.test(combined)) logMatched = true;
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

  let maxRun: AwakeTimer | undefined;
  const finish = (reason: EndReason): Promise<EndInfo> => {
    if (!finished) {
      finished = true;
      endReason = reason;
      signalEnd(reason);
      void (async () => {
        for (const timer of timers) clearInterval(timer);
        const extraWarnings: string[] = [];
        maxRun?.elapsedMs(); // sees a sleep that happened since the last tick
        maxRun?.cancel();
        const runSuspendedMs = Math.round(maxRun?.suspendedMs() ?? 0);
        if (runSuspendedMs > 0) {
          extraWarnings.push(`the machine was suspended for about ${Math.round(runSuspendedMs / 1000)} s while the app ran; that time is not counted against the run's time limit`);
        }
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
        resolveEnd({ reason, leftoverPids, warnings: extraWarnings, ...(runSuspendedMs > 0 ? { suspendedMs: runSuspendedMs } : {}) });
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
  // Both limits are measured in time the machine was awake: a plain setTimeout fires on wake as if the whole sleep had been spent running.
  maxRun = awakeTimer(recipe.maxRunMs, () => void finish({ kind: 'time-limit' }), options.clock);
  const onAbort = (): void => void finish({ kind: 'stopped' });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  ended.then(() => {
    maxRun?.cancel();
    options.signal?.removeEventListener('abort', onAbort);
  });

  // ---- readiness ----
  // Ready needs two things: the ready condition (HTTP answer or log match) and the assigned
  // port being listened on by a process of the app's own tree.
  let listeningPorts: number[] = [];
  let listenCheckError: string | null = null;
  let conditionHeld = false;
  let foreignSince: number | null = null;
  let unverifiable: string | null = null;

  const sampleListening = async (): Promise<void> => {
    try {
      const procs = await listProcesses();
      tracker.observe(procs);
      const owners = await listListeningPorts([...tracker.targets(procs)]);
      listeningPorts = [...owners.keys()].sort((a, b) => a - b);
      listenCheckError = null;
    } catch (error) {
      listenCheckError = (error as Error).message;
    }
  };
  const foreignPortsReason = (ports: number[]): string =>
    `the app listens on port${ports.length === 1 ? '' : 's'} ${ports.join(', ')}, not the assigned port ${port} ` +
    `(it ignores $${recipe.portEnv}). Riron can't run two copies side by side, so this run can't be verified. ` +
    `Make the start command use $${recipe.portEnv}, or set the port in the recipe.`;

  const stopPolling = new AbortController();
  const readyPromise: Promise<'ready' | 'foreign-port'> = (async () => {
    const httpPath = recipe.ready.kind === 'http' ? (recipe.ready.path ?? '/') : '/';
    while (!stopPolling.signal.aborted) {
      await sampleListening();
      const listensOnAssigned = listeningPorts.includes(port);
      conditionHeld = recipe.ready.kind === 'log' ? logMatched : await probeHttp(port, httpPath);
      if (stopPolling.signal.aborted) break;
      if (listensOnAssigned && conditionHeld) return 'ready';
      if (!listensOnAssigned && listeningPorts.length > 0) {
        foreignSince ??= Date.now();
        if (Date.now() - foreignSince >= FOREIGN_PORT_MS) return 'foreign-port';
      } else {
        foreignSince = null;
      }
      await sleep(recipe.ready.kind === 'log' ? LOG_POLL_MS : HTTP_POLL_MS);
    }
    return new Promise<never>(() => undefined); // aborted: never "ready"
  })();
  let startTimer: AwakeTimer | undefined;
  const startTimeout = new Promise<'timeout'>((resolveTimeout) => {
    startTimer = awakeTimer(recipe.startTimeoutMs, () => resolveTimeout('timeout'), options.clock);
  });
  const outcome = await Promise.race([
    readyPromise,
    endSignal.then(() => 'ended' as const),
    startTimeout,
  ]);
  stopPolling.abort();
  startTimer?.elapsedMs(); // sees a sleep that happened since the last tick
  startTimer?.cancel();
  const startSuspendedMs = Math.round(startTimer?.suspendedMs() ?? 0);
  if (startSuspendedMs > 0) {
    warnings.push(`the machine was suspended for about ${Math.round(startSuspendedMs / 1000)} s while the app started; that time is not counted against the start timeout`);
  }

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
    listeningPorts: [...listeningPorts],
    ...(startSuspendedMs > 0 ? { suspendedMs: startSuspendedMs } : {}),
    ...extra,
  });

  if (outcome === 'ready' && !finished) {
    // One sample now, so a grandchild that daemonizes right after start is already known.
    void poll();
    flushLog();
    return handleFor(build('ready', { url: `http://127.0.0.1:${port}` }));
  }

  let timeoutReason: string | undefined;
  if (outcome === 'foreign-port') {
    unverifiable = foreignPortsReason(listeningPorts);
  } else if (outcome === 'timeout') {
    if (listeningPorts.length > 0 && !listeningPorts.includes(port)) unverifiable = foreignPortsReason(listeningPorts);
    else if (listenCheckError !== null) timeoutReason = `could not check which ports the app listens on: ${listenCheckError}`;
    else if (conditionHeld) {
      timeoutReason = `the app looked ready, but nothing in its process tree listens on the assigned port ${port}, so Riron can't confirm the run`;
    }
  }
  if (outcome === 'timeout' || outcome === 'foreign-port') await finish({ kind: 'start-timeout' });
  else await ended;
  const reason = (endReason ?? { kind: 'stopped' }) as EndReason;
  switch (reason.kind) {
    case 'start-timeout':
      if (unverifiable !== null) return handleFor(build('could-not-verify', { reason: unverifiable }));
      return handleFor(build('start-timeout', timeoutReason === undefined ? {} : { reason: timeoutReason }));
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
