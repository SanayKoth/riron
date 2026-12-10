import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { awakeTimer } from '../run/awake-timer.js';
import type { AwakeTimer, AwakeTimerOptions } from '../run/awake-timer.js';
import { buildRunEnv } from '../run/env.js';
import type { AppHandle } from '../run/harness.js';
import { TreeTracker, isPidAlive, killTree } from '../run/process.js';
import type { Recipe } from '../run/recipe.js';
import { readPackageBins } from './discover.js';
import { DEFAULT_PROBE_TIMEOUT_MS } from './format.js';
import type { CliProbe, HttpProbe, Probe } from './format.js';

export const MAX_CAPTURE_BYTES = 256 * 1024;
export const MAX_LOG_LINES = 50;

export type ObservationError = 'timeout' | 'connection' | 'app-ended' | 'unsupported-bin' | 'unknown-bin';

export interface Observation {
  probeId: string;
  kind: 'http' | 'cli';
  durationMs: number;
  /** App log lines written while this probe ran (the last 50 at most). */
  log: string[];
  /** The first error-looking line among all log lines written during this probe (before the cut to 50). */
  firstErrorLine?: string;
  /** The app had ended (crashed or exited) after this probe. */
  appEnded?: boolean;
  /** Time the machine was suspended (asleep) while this probe ran; only present when above 0. It is not counted in `durationMs` or against the probe's time limit. */
  suspendedMs?: number;
  error?: ObservationError;
  errorMessage?: string;
  // HTTP
  method?: string;
  /** The concrete path that was requested, with params filled in. */
  path?: string;
  status?: number;
  /** content-type and location only. */
  headers?: { 'content-type'?: string; location?: string };
  /** Every response header name, for noise learning; never compared in v0. */
  headerNames?: string[];
  /** First 256 KB of the body as text. */
  body?: string;
  bodyTruncated?: boolean;
  /** The parsed body, when the content type is JSON and it parses. */
  json?: unknown;
  // CLI
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
}

export interface Binding {
  probeId: string;
  param: string;
  value: string;
  /** The probe whose response gave the value, or 'fallback'. */
  from: string;
}

/** A function, so that TypeScript does not assume the signal stays as it was checked before an await. */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

function stripQuery(path: string): string {
  const q = path.indexOf('?');
  return q === -1 ? path : path.slice(0, q);
}

const segmentsOf = (path: string): string[] => stripQuery(path).split('/').filter((s) => s !== '');

const normalizeKey = (key: string): string => key.replace(/_/g, '').toLowerCase();

function idLike(value: unknown): string | null {
  if (typeof value === 'string' && value !== '' && value.length <= 200) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

/**
 * The first value, in document order, of a key named like the param (`todoId` and `todo_id`
 * match each other), else of a key named like the param without its `Id`/`_id` suffix, else of
 * an `id` or `_id` key. Only strings and integers are taken.
 */
export function extractParamValue(json: unknown, param: string): string | null {
  const exact = normalizeKey(param);
  const base = normalizeKey(param.replace(/(?:_id|Id)$/, ''));
  const tiers: (string | null)[] = [null, null, null];
  const walk = (value: unknown): void => {
    if (tiers[0] !== null) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        const normalized = normalizeKey(key);
        const found = idLike(child);
        if (found !== null) {
          if (normalized === exact) tiers[0] ??= found;
          else if (base !== '' && base !== exact && normalized === base) tiers[1] ??= found;
          else if (normalized === 'id') tiers[2] ??= found;
        }
        if (tiers[0] !== null) return;
        walk(child);
      }
    }
  };
  walk(json);
  return tiers[0] ?? tiers[1] ?? tiers[2] ?? null;
}

/**
 * Fills a probe's `:name` segments from ids seen in earlier GET responses of the same run: the
 * most recent earlier GET whose path is a prefix of this one first, then any earlier GET (most
 * recent first). Only 2xx JSON responses count. With nothing found, the value is `1`.
 */
export function bindParams(probe: HttpProbe, earlier: readonly Observation[]): { path: string; bindings: Binding[] } {
  const bindings: Binding[] = [];
  let path = probe.request.path;
  const gets = earlier.filter(
    (o) => o.kind === 'http' && o.method === 'GET' && o.json !== undefined && o.status !== undefined && o.status >= 200 && o.status < 300,
  );
  for (const param of probe.params ?? []) {
    const mine = segmentsOf(path);
    const isPrefix = (o: Observation): boolean => {
      const theirs = segmentsOf(o.path ?? '');
      return theirs.length <= mine.length && theirs.every((segment, i) => segment === mine[i]);
    };
    const recentFirst = [...gets].reverse();
    const ordered = [...recentFirst.filter(isPrefix), ...recentFirst.filter((o) => !isPrefix(o))];
    let value = '1';
    let from = 'fallback';
    for (const candidate of ordered) {
      const found = extractParamValue(candidate.json, param);
      if (found !== null) {
        value = found;
        from = candidate.probeId;
        break;
      }
    }
    const [pathPart = '', ...query] = path.split('?');
    const filled = pathPart
      .split('/')
      .map((segment) => (segment === `:${param}` ? encodeURIComponent(value) : segment))
      .join('/');
    path = [filled, ...query].join('?');
    bindings.push({ probeId: probe.id, param, value, from });
  }
  return { path, bindings };
}

export interface RunProbesOptions {
  /** The recipe the app was started with; its port variable is part of the CLI environment. */
  recipe: Recipe;
  /** Environment PATH is taken from. Default: process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * Concrete paths (probe id -> path) bound in reference run A. When given, no binding happens:
   * every run sends identical requests. When absent, params are bound from this run's responses.
   */
  fixedPaths?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** Test hooks for the clock behind each probe's time limit (see `awakeTimer`). */
  clock?: AwakeTimerOptions;
  /**
   * Stop at the probe during which the app ended instead of marking the probes after it
   * `app-ended`: the result then holds observations up to and including that probe, and the
   * caller decides what happens to the rest (a restart). An interruption still marks the rest.
   */
  stopOnCrash?: boolean;
}

export interface RunProbesResult {
  observations: Observation[];
  bindings: Binding[];
  /** With `stopOnCrash`: the index (in the probes given) of the probe during which the app ended. The next probe to run is the one after it. */
  crashedAt?: number;
}

function logLines(text: string): string[] {
  if (text === '') return [];
  return text.replace(/\n$/, '').split('\n');
}

export const MAX_ERROR_LINE_CHARS = 500;
const ERROR_LINE = /^\s*(?:Uncaught\s+)?(?:[A-Za-z_$][\w$]*)?(?:Error|Exception)(?:\s*\[[^\]\n]*\])?:/;
const STACK_FRAME = /^\s+at /;

/**
 * The line of a log that says what went wrong: the first line that looks like an error
 * (`Error: x`, `TypeError: x`, `Uncaught MyAppError: x`, `Error [ERR_X]: x`); else the line just
 * before the first stack frame (`    at ...`), when it is not blank; else `undefined`. Cut to 500
 * characters.
 */
export function firstErrorLine(lines: string[]): string | undefined {
  const cut = (line: string): string => (line.length > MAX_ERROR_LINE_CHARS ? line.slice(0, MAX_ERROR_LINE_CHARS) : line);
  const direct = lines.find((line) => ERROR_LINE.test(line));
  if (direct !== undefined) return cut(direct);
  const frame = lines.findIndex((line) => STACK_FRAME.test(line));
  const before = frame > 0 ? lines[frame - 1] : undefined;
  return before !== undefined && before.trim() !== '' ? cut(before) : undefined;
}

async function readCapped(response: Response): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (reader === undefined) return { text: '', truncated: false };
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    size += value.byteLength;
    if (size > MAX_CAPTURE_BYTES) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return { text: Buffer.concat(chunks).subarray(0, MAX_CAPTURE_BYTES).toString('utf8'), truncated };
}

async function runHttp(handle: AppHandle, probe: HttpProbe, path: string, signal?: AbortSignal, clock?: AwakeTimerOptions): Promise<Observation> {
  const { request } = probe;
  const observation: Observation = {
    probeId: probe.id,
    kind: 'http',
    method: request.method,
    path,
    durationMs: 0,
    log: [],
  };
  const headers: Record<string, string> = { ...request.headers };
  let body: string | undefined;
  if (request.body !== undefined) {
    if ('json' in request.body) {
      body = JSON.stringify(request.body.json);
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    } else {
      body = request.body.text;
    }
  }
  const timeoutMs = probe.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  // The limit is measured in time the machine was awake: AbortSignal.timeout would fire on wake as if the whole sleep had been spent waiting.
  const timeout = new AbortController();
  const timer = awakeTimer(timeoutMs, () => timeout.abort(), clock);
  const signals = [timeout.signal, ...(signal === undefined ? [] : [signal])];
  try {
    const response = await fetch(`${handle.result.url}${path}`, {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.any(signals),
      ...(body === undefined ? {} : { body }),
    });
    observation.status = response.status;
    observation.headers = {};
    const contentType = response.headers.get('content-type');
    const location = response.headers.get('location');
    if (contentType !== null) observation.headers['content-type'] = contentType;
    if (location !== null) observation.headers.location = location;
    observation.headerNames = [...response.headers.keys()].sort();
    const read = await readCapped(response);
    observation.body = read.text;
    if (read.truncated) observation.bodyTruncated = true;
    if (!read.truncated && contentType !== null && /json/i.test(contentType)) {
      try {
        observation.json = JSON.parse(read.text);
      } catch {
        /* not JSON after all: compared as text */
      }
    }
  } catch (error) {
    const err = error as Error & { cause?: { code?: string; message?: string } };
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      observation.error = 'timeout';
      observation.errorMessage = `no complete response within ${timeoutMs} ms`;
    } else {
      observation.error = 'connection';
      observation.errorMessage = err.cause?.code ?? err.cause?.message ?? err.message;
    }
  }
  observation.durationMs = Math.round(timer.elapsedMs() * 10) / 10;
  timer.cancel();
  recordSuspended(observation, timer);
  return observation;
}

function recordSuspended(observation: Observation, timer: AwakeTimer): void {
  const suspendedMs = Math.round(timer.suspendedMs());
  if (suspendedMs > 0) observation.suspendedMs = suspendedMs;
}

type BinResolution = { file: string } | { error: 'unknown-bin' | 'unsupported-bin'; message: string };

function resolveBin(appRoot: string, bin: string): BinResolution {
  const declared = readPackageBins(appRoot).find((entry) => entry.name === bin);
  if (declared === undefined) {
    return { error: 'unknown-bin', message: `"${bin}" is not a "bin" declared in package.json` };
  }
  const file = resolve(appRoot, declared.file);
  const rel = relative(appRoot, file);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { error: 'unsupported-bin', message: `bin "${bin}" points outside the project (${declared.file})` };
  }
  try {
    if (!statSync(file).isFile()) return { error: 'unsupported-bin', message: `bin file ${declared.file} is not a file` };
    if (/\.(?:js|cjs|mjs)$/.test(file)) return { file };
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(64);
      const read = readSync(fd, buffer, 0, 64, 0);
      if (/^#!\s*\/usr\/bin\/env\s+node\b/.test(buffer.subarray(0, read).toString('utf8'))) return { file };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { error: 'unsupported-bin', message: `bin file ${declared.file} could not be read` };
  }
  return {
    error: 'unsupported-bin',
    message: `bin file ${declared.file} is not JavaScript (no .js/.cjs/.mjs extension and no "#!/usr/bin/env node" line); v0 only runs JavaScript bins`,
  };
}

async function runCli(handle: AppHandle, probe: CliProbe, appRoot: string, options: RunProbesOptions): Promise<Observation> {
  const observation: Observation = { probeId: probe.id, kind: 'cli', durationMs: 0, log: [] };
  const resolved = resolveBin(appRoot, probe.command.bin);
  if ('error' in resolved) {
    observation.error = resolved.error;
    observation.errorMessage = resolved.message;
    return observation;
  }
  const env = buildRunEnv({
    base: options.baseEnv ?? process.env,
    runDir: handle.runDir,
    port: handle.result.port,
    recipe: options.recipe,
    appRoot,
  });
  const timeoutMs = probe.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let cliTimer: AwakeTimer | undefined;
  const child = spawn(process.execPath, [resolved.file, ...probe.command.args], {
    cwd: appRoot,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const sizes = { out: 0, err: 0 };
  let truncated = false;
  const collect = (chunks: Buffer[], key: 'out' | 'err') => (chunk: Buffer) => {
    const room = MAX_CAPTURE_BYTES - sizes[key];
    if (chunk.length > room) truncated = true;
    if (room > 0) {
      chunks.push(chunk.subarray(0, room));
      sizes[key] += Math.min(room, chunk.length);
    }
  };
  child.stdout.on('data', collect(out, 'out'));
  child.stderr.on('data', collect(err, 'err'));
  child.stdin.on('error', () => undefined); // the program may exit without reading its input
  child.stdin.end(probe.command.stdin ?? '');

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; spawnError?: Error }>(
    (resolveOutcome) => {
      let timedOut = false;
      let settled = false;
      const done = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
        if (settled) return;
        settled = true;
        cliTimer?.cancel();
        resolveOutcome({ code, signal, timedOut, ...(spawnError === undefined ? {} : { spawnError }) });
      };
      // The limit is measured in time the machine was awake (see `awakeTimer`).
      cliTimer = awakeTimer(timeoutMs, () => {
        timedOut = true;
        const pid = child.pid;
        const killed = pid === undefined ? Promise.resolve() : killTree({ tracker: new TreeTracker(pid, pid), graceMs: 500 }).then(() => undefined);
        void killed.catch(() => undefined).then(() => sleep(1000)).then(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          done(child.exitCode, child.signalCode ?? 'SIGKILL');
        });
      }, options.clock);
      child.once('error', (error) => done(null, null, error));
      child.once('close', (code, signal) => done(code, signal));
    },
  );
  if (cliTimer !== undefined) {
    observation.durationMs = Math.round(cliTimer.elapsedMs() * 10) / 10;
    recordSuspended(observation, cliTimer);
  }
  observation.stdout = Buffer.concat(out).toString('utf8');
  observation.stderr = Buffer.concat(err).toString('utf8');
  if (truncated) observation.outputTruncated = true;
  if (outcome.spawnError !== undefined) {
    observation.error = 'connection';
    observation.errorMessage = `could not start the bin: ${outcome.spawnError.message}`;
    return observation;
  }
  observation.exitCode = outcome.code;
  observation.signal = outcome.signal;
  if (outcome.timedOut) {
    observation.error = 'timeout';
    observation.errorMessage = `did not exit within ${timeoutMs} ms`;
  }
  return observation;
}

/**
 * Runs probes one at a time against a ready app. Returns one observation per probe, in order.
 * If the app ends during a probe, the remaining probes get `error: 'app-ended'`, unless
 * `stopOnCrash` is set (see there).
 */
export async function runProbes(
  handle: AppHandle,
  probes: readonly Probe[],
  appRoot: string,
  options: RunProbesOptions,
): Promise<RunProbesResult> {
  const observations: Observation[] = [];
  const bindings: Binding[] = [];
  let endedFlag = false;
  void handle.ended.then(() => {
    endedFlag = true;
  });
  const appHasEnded = (): boolean => endedFlag || (handle.pid > 0 && !isPidAlive(handle.pid));
  let appEnded = false;
  let crashedAt: number | undefined;

  for (const [probeIndex, probe] of probes.entries()) {
    let path: string | undefined;
    if (probe.kind === 'http') {
      const fixed = options.fixedPaths?.[probe.id];
      if (fixed !== undefined) {
        path = fixed;
      } else if (probe.params === undefined || probe.params.length === 0) {
        path = probe.request.path;
      } else {
        const bound = bindParams(probe, observations);
        path = bound.path;
        bindings.push(...bound.bindings);
      }
    }
    if (appEnded || options.signal?.aborted === true) {
      observations.push({
        probeId: probe.id,
        kind: probe.kind,
        durationMs: 0,
        log: [],
        error: 'app-ended',
        errorMessage: appEnded ? 'the app ended during an earlier probe' : 'the run was interrupted',
        ...(probe.kind === 'http' ? { method: probe.request.method, ...(path === undefined ? {} : { path }) } : {}),
      });
      continue;
    }

    const logBefore = handle.getLog().length;
    const observation =
      probe.kind === 'http'
        ? await runHttp(handle, probe, path as string, options.signal, options.clock)
        : await runCli(handle, probe, appRoot, options);
    const suspicious =
      observation.error === 'connection' || observation.error === 'timeout' || (observation.status ?? 0) >= 500;
    if (suspicious) {
      // A crash shows up as a dropped connection first; give the process a moment to be gone.
      const deadline = Date.now() + (observation.error === 'connection' ? 800 : 100);
      while (!appHasEnded() && Date.now() < deadline) await sleep(25);
    }
    if (appHasEnded()) {
      appEnded = true;
      observation.appEnded = true;
      crashedAt ??= probeIndex;
    }
    const logAfter = handle.getLog();
    const written = logLines(logAfter.length >= logBefore ? logAfter.slice(logBefore) : logAfter);
    observation.log = written.slice(-MAX_LOG_LINES);
    const errorLine = firstErrorLine(written);
    if (errorLine !== undefined) observation.firstErrorLine = errorLine;
    observations.push(observation);
    if (appEnded && options.stopOnCrash === true && !isAborted(options.signal)) break;
  }
  return { observations, bindings, ...(options.stopOnCrash === true && crashedAt !== undefined ? { crashedAt } : {}) };
}

/** What identifies one run of the app: its folders and port, which differ from run to run. */
export interface RunIdentity {
  runDir: string;
  appRoot: string;
  /** realpath forms (on macOS `/private/var/...` for `/var/...`), taken while the folder exists. */
  realRunDir?: string;
  realAppRoot?: string;
  port: number;
}

/** Reads the identity of a ready run. Call it before `stop()`, which deletes the run folder. */
export function runIdentity(handle: AppHandle): RunIdentity {
  const real = (path: string): string | undefined => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  const realRunDir = real(handle.runDir);
  const realAppRoot = real(handle.appRoot);
  return {
    runDir: handle.runDir,
    appRoot: handle.appRoot,
    port: handle.result.port,
    ...(realRunDir === undefined ? {} : { realRunDir }),
    ...(realAppRoot === undefined ? {} : { realAppRoot }),
  };
}
