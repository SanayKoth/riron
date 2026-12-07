import { describe, expect, it } from 'vitest';
import { awakeTimer } from '../../src/run/awake-timer.js';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('awakeTimer', () => {
  it('fires once, after the awake limit (the clock runs 50 times faster than real time)', async () => {
    let fired = 0;
    const timer = awakeTimer(2000, () => (fired += 1), { now: () => performance.now() * 50, tickMs: 10, suspendGapMs: 1e9 });
    await wait(300);
    expect(fired).toBe(1);
    expect(timer.elapsedMs()).toBeGreaterThanOrEqual(2000);
    expect(timer.suspendedMs()).toBe(0);
  });

  it('a jump in the clock longer than the gap is a sleep: it is not counted, and the timer does not fire early', async () => {
    let offset = 0;
    let fired = false;
    const timer = awakeTimer(600, () => (fired = true), { now: () => performance.now() + offset, tickMs: 10, suspendGapMs: 5000 });
    await wait(150);
    offset += 120_000; // the machine slept for two minutes
    await wait(250);
    expect(fired).toBe(false); // about 400 ms of awake time have passed, not two minutes
    expect(timer.elapsedMs()).toBeLessThan(600);
    expect(timer.suspendedMs()).toBeGreaterThan(119_000);
    await wait(500);
    expect(fired).toBe(true); // the limit still holds in awake time
  });

  it('a gap below the suspend gap is run time, not a sleep', async () => {
    let offset = 0;
    const timer = awakeTimer(60_000, () => undefined, { now: () => performance.now() + offset, tickMs: 10, suspendGapMs: 5000 });
    await wait(50);
    offset += 3000; // a slow tick, not a sleep
    await wait(50);
    expect(timer.suspendedMs()).toBe(0);
    expect(timer.elapsedMs()).toBeGreaterThanOrEqual(3000);
    timer.cancel();
  });

  it('cancel stops it for good, and the measurements keep working', async () => {
    let fired = false;
    const timer = awakeTimer(100, () => (fired = true), { tickMs: 10 });
    timer.cancel();
    await wait(300);
    expect(fired).toBe(false);
    expect(timer.elapsedMs()).toBeGreaterThanOrEqual(250);
  });
});
