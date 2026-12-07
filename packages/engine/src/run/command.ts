import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { DEFAULT_SUSPEND_GAP_MS, awakeTimer } from './awake-timer.js';
import { buildCommandEnv } from './env.js';
import { LogBuffer } from './log-buffer.js';
import { TreeTracker, killTree, listProcesses } from './process.js';
import { DEFAULT_MEMORY_LIMIT_MB } from './recipe.js';
import { prepareRunWorkspace, removeRunWorkspace } from './workspace.js';
import type { RunWorkspace } from './workspace.js';

/**
 * Why a one-shot command ended.
 * - `exited`: it ended by itself (any exit code).
 * - `riron-timeout` and `riron-memory-limit`: Riron killed the process tree.
 * - `killed-externally`: a signal Riron did not send (for example macOS killing a native binary
 *   under memory pressure), or an exit code that a shell uses for "killed by a signal".
 */
export type CommandEndReason = 'exited' | 'riron-timeout' | 'riron-memory-limit' | 'killed-externally';

export interface RunCommandOptions {
  /** Riron home; the run copy lives under `<home>/runs/<runId>`. */
  home: string;
  /** argv; `command[0]` is resolved through the stripped PATH. */
  command: string[];
  timeoutMs: number;
  /** Use this run copy (made by `prepareRunWorkspace`). The caller removes it. */
  workspace?: RunWorkspace;
  /** Without `workspace`: the export to clone and the project whose node_modules are cloned. */
  exportDir?: string;
  projectRoot?: string;
  /** Keep the run copy this call made and return it in `workspace`; the caller removes it. */
  keepWorkspace?: boolean;
  /** Relative to the app root. Default ".". */
  cwd?: string;
  /** Extra environment values, applied after the allowlist. */
  env?: Record<string, string>;
  /** Limit on the resident memory of the whole process tree. Default 2048. */
  memoryLimitMb?: number;
  /** PATH is taken from here. Default process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Lines of output to keep. Default 200. */
  tailLines?: number;
  /** Time between memory samples. Default 500. */
  pollMs?: number;
  /**
   * Test hooks. `now` is the clock behind the time limit and the reported duration (default
   * `performance.now`); `tickMs` is how often the limit is checked (default a twentieth of the
   * limit, between 25 ms and 1 s); `suspendGapMs` is the gap between two ticks above which the
   * machine counts as suspended (default 5 s, in `now` units).
   */
  now?: () => number;
  tickMs?: number;
  suspendGapMs?: number;
}

export interface CommandResult {
  runId: string;
  runDir: string;
  appRoot: string;
  endReason: CommandEndReason;
  /** Null when a signal ended it. */
  exitCode: number | null;
  signal: string | null;
  /** Time the command ran, without any time the machine spent suspended (asleep). */
  durationMs: number;
  /** Time the machine was suspended (asleep) while the command ran; not counted in `durationMs` or against the time limit. */
  suspendedMs: number;
  /** Peak resident memory of the process tree, from the `ps` polling (0 when it ended before the first sample). */
  peakRssMb: number;
  /** The last lines of the combined stdout and stderr. */
  outputTail: string[];
  /** The combined output (the first 256 KB and the last of up to 1 MB), for parsing. */
  output: string;
  /** Pids still alive after the tree kill (normally empty). */
  leftoverPids: number[];
  warnings: string[];
  /** Only with `keepWorkspace`. */
  workspace?: RunWorkspace;
}

const DEFAULT_TAIL_LINES = 200;
const DEFAULT_POLL_MS = 500;
const EXIT_DRAIN_MS = 300;
/** Exit codes 129 to 159 are what a shell reports for a command that a signal ended (128 + signal). */
const SHELL_SIGNAL_BASE = 128;
const SIGNAL_NAMES: Record<number, string> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  4: 'SIGILL',
  6: 'SIGABRT',
  8: 'SIGFPE',
  9: 'SIGKILL',
  10: 'SIGBUS',
  11: 'SIGSEGV',
  13: 'SIGPIPE',
  15: 'SIGTERM',
};

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

/** The signal a shell-style exit code stands for (`137` is `SIGKILL`), or null for an ordinary code. */
export function signalOfExitCode(code: number | null): string | null {
  if (code === null || code <= SHELL_SIGNAL_BASE || code > SHELL_SIGNAL_BASE + 31) return null;
  return SIGNAL_NAMES[code - SHELL_SIGNAL_BASE] ?? `SIG${code - SHELL_SIGNAL_BASE}`;
}

/**
 * Runs one command to its exit in a run copy: the run harness's workspace, environment allowlist
 * and process-tree kill, but no port and no readiness. It ends when the command exits, when the
 * time limit passes, when the process tree's memory passes the limit, or when `signal` aborts.
 * Whatever ended it, the whole process tree is killed and confirmed gone before this resolves.
 * Spawn failures throw; a missing node_modules throws `DepsMissingError` (see `prepareRunWorkspace`).
 */
export async function runCommand(options: RunCommandOptions): Promise<CommandResult> {
  const home = resolve(options.home);
  let workspace = options.workspace;
  let ownWorkspace = false;
  if (workspace === undefined) {
    if (options.exportDir === undefined || options.projectRoot === undefined) {
      throw new Error('runCommand needs either a workspace or an exportDir and a projectRoot');
    }
    workspace = await prepareRunWorkspace({ home, exportDir: options.exportDir, projectRoot: options.projectRoot });
    ownWorkspace = true;
  }
  const keep = ownWorkspace && options.keepWorkspace === true;
  let failed = true;
  try {
    const result = await execute(options, workspace);
    failed = false;
    return keep ? { ...result, workspace } : result;
  } finally {
    if (ownWorkspace && (!keep || failed)) await removeRunWorkspace(home, workspace.runDir).catch(() => undefined);
  }
}

async function execute(options: RunCommandOptions, workspace: RunWorkspace): Promise<CommandResult> {
  const { runId, runDir, appRoot } = workspace;
  const memoryLimitMb = options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const env = buildCommandEnv({
    base: options.baseEnv ?? process.env,
    runDir,
    appRoot,
    memoryLimitMb,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const cwd = resolve(appRoot, options.cwd ?? '.');
  const warnings = [...workspace.warnings];
  const log = new LogBuffer();
  const now = options.now ?? (() => performance.now());

  let child: ChildProcess;
  try {
    child = spawn(options.command[0] as string, options.command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(`could not start ${options.command[0]}: ${(error as Error).message}`);
  }
  const spawnError = await new Promise<Error | null>((resolveSpawn) => {
    if (child.pid !== undefined) {
      resolveSpawn(null);
      return;
    }
    child.once('error', (error) => resolveSpawn(error));
  });
  if (spawnError !== null || child.pid === undefined) {
    throw new Error(`could not start ${options.command[0]}: ${spawnError?.message ?? 'unknown error'}`);
  }
  child.on('error', () => undefined);
  const pid = child.pid;
  const tracker = new TreeTracker(pid, pid);

  let outputOpen = 2;
  let drained: () => void = () => undefined;
  const drainedPromise = new Promise<void>((resolveDrained) => {
    drained = resolveDrained;
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk: Buffer) => log.append(chunk));
    stream?.on('error', () => undefined);
    stream?.on('end', () => {
      if (--outputOpen === 0) drained();
    });
  }

  type Ending = { reason: CommandEndReason; code: number | null; signal: string | null };
  let resolveEnding: (ending: Ending) => void = () => undefined;
  const endingPromise = new Promise<Ending>((resolveEndingPromise) => {
    resolveEnding = resolveEndingPromise;
  });
  let ended = false;
  const end = (ending: Ending): void => {
    if (ended) return;
    ended = true;
    resolveEnding(ending);
  };

  child.once('exit', (code, signal) => {
    // Give the output pipes a moment to deliver what the command printed just before exiting.
    void Promise.race([drainedPromise, sleep(EXIT_DRAIN_MS)]).then(() => {
      if (signal !== null) end({ reason: 'killed-externally', code, signal });
      else end({ reason: 'exited', code, signal: null });
    });
  });

  let peakKb = 0;
  let polling = false;
  const poll = async (): Promise<void> => {
    if (polling || ended) return;
    polling = true;
    try {
      const rssKb = tracker.observe(await listProcesses());
      peakKb = Math.max(peakKb, rssKb);
      if (rssKb / 1024 > memoryLimitMb) end({ reason: 'riron-memory-limit', code: null, signal: null });
    } catch {
      /* a failed ps call is retried at the next poll */
    } finally {
      polling = false;
    }
  };
  const pollTimer = setInterval(() => void poll(), options.pollMs ?? DEFAULT_POLL_MS);
  const firstPoll = setTimeout(() => void poll(), 100);
  // The limit is measured in time the machine was awake (see `awakeTimer`): a healthy command that was asleep for longer than the limit is not a hang.
  const timer = awakeTimer(options.timeoutMs, () => end({ reason: 'riron-timeout', code: null, signal: null }), {
    now,
    ...(options.tickMs === undefined ? {} : { tickMs: options.tickMs }),
    suspendGapMs: options.suspendGapMs ?? DEFAULT_SUSPEND_GAP_MS,
  });
  const onAbort = (): void => end({ reason: 'riron-timeout', code: null, signal: null });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted === true) onAbort();

  const ending = await endingPromise;
  clearInterval(pollTimer);
  clearTimeout(firstPoll);
  timer.cancel();
  options.signal?.removeEventListener('abort', onAbort);
  const durationMs = Math.round(timer.elapsedMs());
  const suspendedMs = timer.suspendedMs();
  if (suspendedMs > 0) {
    warnings.push(`the machine was suspended for about ${Math.round(suspendedMs / 1000)} s while this command ran; that time is not counted against the time limit or in the duration`);
  }

  // Whatever ended it, nothing of the tree may outlive the call.
  let leftoverPids: number[] = [];
  try {
    const procs = await listProcesses();
    peakKb = Math.max(peakKb, tracker.observe(procs));
    const killed = await killTree({ tracker });
    leftoverPids = killed.remaining;
    warnings.push(...killed.warnings);
  } catch (error) {
    warnings.push(`killing the process tree failed: ${(error as Error).message}`);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (options.signal?.aborted === true) throw new Error('interrupted');

  let reason = ending.reason;
  let signal = ending.signal;
  if (reason === 'exited') {
    const shellSignal = signalOfExitCode(ending.code);
    if (shellSignal !== null) {
      reason = 'killed-externally';
      signal = shellSignal;
    }
  }
  const tailLines = options.tailLines ?? DEFAULT_TAIL_LINES;
  const text = log.tailText(tailLines);
  return {
    runId,
    runDir,
    appRoot,
    endReason: reason,
    exitCode: ending.code,
    signal,
    durationMs,
    suspendedMs: Math.round(suspendedMs),
    peakRssMb: Math.round(peakKb / 1024),
    outputTail: text === '' ? [] : text.replace(/\n$/, '').split('\n'),
    output: log.toString(),
    leftoverPids,
    warnings,
  };
}
