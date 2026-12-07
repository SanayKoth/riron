/** A gap this long between two ticks of an awake timer means the machine was suspended, not that anything ran. */
export const DEFAULT_SUSPEND_GAP_MS = 5000;

export interface AwakeTimerOptions {
  /** The clock behind the limit and the elapsed time. Default `performance.now`. */
  now?: () => number;
  /** How often the limit is checked. Default a twentieth of the limit, between 25 ms and 1 s. */
  tickMs?: number;
  /** The gap between two ticks above which the machine counts as suspended, in `now` units. Default 5 s. */
  suspendGapMs?: number;
}

export interface AwakeTimer {
  /** Stops the timer; `onExpire` does not fire after this. `elapsedMs` and `suspendedMs` keep working. */
  cancel(): void;
  /** Time since the timer started, without the time the machine spent suspended (asleep). */
  elapsedMs(): number;
  /** Time the machine was suspended since the timer started, as far as the timer has seen. */
  suspendedMs(): number;
}

/**
 * A time limit measured in time the machine was awake. A single `setTimeout` is not: it cannot
 * fire while the machine sleeps, and on wake it fires before anything else is looked at, so a
 * healthy run that was asleep for longer than the limit would be reported as a hang. This timer
 * ticks, sees the gap on wake, and does not count it. `onExpire` fires at most once, when the
 * awake time reaches `limitMs`.
 */
export function awakeTimer(limitMs: number, onExpire: () => void, options: AwakeTimerOptions = {}): AwakeTimer {
  const now = options.now ?? (() => performance.now());
  const tickMs = options.tickMs ?? Math.min(1000, Math.max(25, Math.floor(limitMs / 20)));
  const suspendGapMs = options.suspendGapMs ?? DEFAULT_SUSPEND_GAP_MS;
  const startedAt = now();
  let lastTick = startedAt;
  let suspended = 0;
  const account = (): number => {
    const at = now();
    const gap = at - lastTick;
    lastTick = at;
    if (gap > suspendGapMs) suspended += gap - tickMs;
    return Math.max(0, at - startedAt - suspended);
  };
  let interval: NodeJS.Timeout | undefined = setInterval(() => {
    if (account() >= limitMs) {
      cancel();
      onExpire();
    }
  }, tickMs);
  function cancel(): void {
    if (interval !== undefined) clearInterval(interval);
    interval = undefined;
  }
  return { cancel, elapsedMs: account, suspendedMs: () => suspended };
}
