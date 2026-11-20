import { watch } from 'node:fs';

export const DEFAULT_QUIET_MS = 15_000;

/** Timer and time source, injectable so tests can use fake time. */
export interface Clock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Milliseconds since the epoch. */
  now(): number;
}

export const systemClock: Clock = {
  // Looked up at call time so test-framework fake timers also apply.
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface FileWatcher {
  close(): void;
}

/**
 * Starts watching `root` recursively. `onChange` gets the changed path relative to `root`,
 * or null when the platform did not say which file changed.
 */
export type WatcherFactory = (
  root: string,
  onChange: (relativePath: string | null) => void,
  onError: (error: unknown) => void,
) => FileWatcher;

export const fsWatcherFactory: WatcherFactory = (root, onChange, onError) => {
  const watcher = watch(root, { recursive: true }, (_event, filename) => {
    onChange(filename === null || filename === undefined ? null : String(filename));
  });
  watcher.on('error', onError);
  return watcher;
};

export type SettleState = 'idle' | 'settling';

export interface SettledInfo {
  projectRoot: string;
  sessionId: string | undefined;
  /** ISO time of the first Stop of this settle. */
  stopReceivedAt: string;
  settledAt: string;
}

export type SettleEvent =
  | { type: 'settling'; projectRoot: string; sessionId: string | undefined }
  | { type: 'restarted'; projectRoot: string; reason: 'stop' | 'change'; path?: string | null }
  | { type: 'cancelled'; projectRoot: string }
  | ({ type: 'settled' } & SettledInfo);

export interface SettleDetectorOptions {
  projectRoot: string;
  quietMs?: number;
  clock?: Clock;
  watcherFactory?: WatcherFactory;
  onEvent: (event: SettleEvent) => void;
  onLog?: (message: string) => void;
}

/** True for changes inside `.git` or `node_modules` (at any depth). */
export function isIgnoredPath(relativePath: string): boolean {
  return relativePath.split(/[\\/]/).some((part) => part === '.git' || part === 'node_modules');
}

/** Settle state machine for one project root. */
export class SettleDetector {
  readonly projectRoot: string;
  private readonly quietMs: number;
  private readonly clock: Clock;
  private readonly watcherFactory: WatcherFactory;
  private readonly onEvent: (event: SettleEvent) => void;
  private readonly onLog: (message: string) => void;

  private current: SettleState = 'idle';
  private timer: unknown;
  private watcher: FileWatcher | undefined;
  private sessionId: string | undefined;
  private stopReceivedAt = '';

  constructor(options: SettleDetectorOptions) {
    this.projectRoot = options.projectRoot;
    this.quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
    this.clock = options.clock ?? systemClock;
    this.watcherFactory = options.watcherFactory ?? fsWatcherFactory;
    this.onEvent = options.onEvent;
    this.onLog = options.onLog ?? (() => {});
  }

  get state(): SettleState {
    return this.current;
  }

  /** The main agent finished a turn. */
  stop(sessionId?: string): void {
    if (sessionId !== undefined) this.sessionId = sessionId;
    if (this.current === 'idle') {
      this.current = 'settling';
      this.stopReceivedAt = new Date(this.clock.now()).toISOString();
      this.startWatching();
      this.armTimer();
      this.onEvent({ type: 'settling', projectRoot: this.projectRoot, sessionId: this.sessionId });
    } else {
      this.armTimer();
      this.onEvent({ type: 'restarted', projectRoot: this.projectRoot, reason: 'stop' });
    }
  }

  /** The user sent a new prompt: whatever was settling is abandoned. */
  promptSubmit(): void {
    if (this.current !== 'settling') return;
    this.reset();
    this.onEvent({ type: 'cancelled', projectRoot: this.projectRoot });
  }

  /** Stops all timers and watchers without emitting anything. */
  dispose(): void {
    this.reset();
  }

  private startWatching(): void {
    try {
      this.watcher = this.watcherFactory(
        this.projectRoot,
        (path) => this.fileChanged(path),
        (error) => this.onLog(`file watcher error in ${this.projectRoot}: ${describe(error)}`),
      );
    } catch (error) {
      // Without a watcher we can still settle on the quiet timer alone.
      this.onLog(`cannot watch ${this.projectRoot}: ${describe(error)}`);
    }
  }

  private fileChanged(path: string | null): void {
    if (this.current !== 'settling') return;
    if (path !== null && isIgnoredPath(path)) return;
    this.armTimer();
    this.onEvent({ type: 'restarted', projectRoot: this.projectRoot, reason: 'change', path });
  }

  private armTimer(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = this.clock.setTimeout(() => this.fire(), this.quietMs);
  }

  private fire(): void {
    this.timer = undefined;
    if (this.current !== 'settling') return;
    const info: SettledInfo = {
      projectRoot: this.projectRoot,
      sessionId: this.sessionId,
      stopReceivedAt: this.stopReceivedAt,
      settledAt: new Date(this.clock.now()).toISOString(),
    };
    this.reset();
    this.onEvent({ type: 'settled', ...info });
  }

  private reset(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    try {
      this.watcher?.close();
    } catch {
      /* already closed */
    }
    this.watcher = undefined;
    this.current = 'idle';
    this.sessionId = undefined;
    this.stopReceivedAt = '';
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
