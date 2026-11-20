import type { Clock, FileWatcher, WatcherFactory } from '../../src/settle/index.js';

export const EPOCH = Date.UTC(2026, 0, 1, 12, 0, 0);

/** Deterministic clock: time only moves when the test calls advance(). */
export class FakeClock implements Clock {
  private elapsed = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { due: number; callback: () => void }>();

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { due: this.elapsed + ms, callback });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  now(): number {
    return EPOCH + this.elapsed;
  }
  get pendingTimers(): number {
    return this.timers.size;
  }
  /** Moves time forward, firing due timers in order (timers may arm new timers). */
  advance(ms: number): void {
    const target = this.elapsed + ms;
    for (;;) {
      let nextId: number | undefined;
      let nextDue = Infinity;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && timer.due < nextDue) {
          nextId = id;
          nextDue = timer.due;
        }
      }
      if (nextId === undefined) break;
      const timer = this.timers.get(nextId);
      this.timers.delete(nextId);
      this.elapsed = nextDue;
      timer?.callback();
    }
    this.elapsed = target;
  }
}

export class FakeWatcher implements FileWatcher {
  closed = false;
  constructor(
    readonly root: string,
    private readonly onChange: (relativePath: string | null) => void,
  ) {}
  emit(relativePath: string | null): void {
    if (!this.closed) this.onChange(relativePath);
  }
  close(): void {
    this.closed = true;
  }
}

export class FakeWatchers {
  readonly created: FakeWatcher[] = [];
  readonly factory: WatcherFactory = (root, onChange) => {
    const watcher = new FakeWatcher(root, onChange);
    this.created.push(watcher);
    return watcher;
  };
  get open(): FakeWatcher[] {
    return this.created.filter((w) => !w.closed);
  }
  get last(): FakeWatcher {
    const watcher = this.created.at(-1);
    if (watcher === undefined) throw new Error('no watcher was created');
    return watcher;
  }
}
