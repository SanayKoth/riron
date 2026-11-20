import { describe, expect, it } from 'vitest';
import { SettleDetector, SettleManager, isIgnoredPath } from '../../src/index.js';
import type { HookEvent, SettleEvent } from '../../src/index.js';
import { EPOCH, FakeClock, FakeWatchers } from '../helpers/fakes.js';
import { createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';

const QUIET = 1000;
const iso = (ms: number) => new Date(EPOCH + ms).toISOString();

function setupDetector() {
  const clock = new FakeClock();
  const watchers = new FakeWatchers();
  const events: SettleEvent[] = [];
  const detector = new SettleDetector({
    projectRoot: '/proj',
    quietMs: QUIET,
    clock,
    watcherFactory: watchers.factory,
    onEvent: (e) => events.push(e),
  });
  const settled = () => events.filter((e) => e.type === 'settled');
  return { clock, watchers, events, detector, settled };
}

describe('SettleDetector', () => {
  it('a stop followed by quiet settles exactly once, with the right payload', () => {
    const { clock, watchers, detector, events, settled } = setupDetector();
    clock.advance(500);
    detector.stop('sess-1');
    expect(detector.state).toBe('settling');
    expect(watchers.open).toHaveLength(1);
    expect(watchers.last.root).toBe('/proj');

    clock.advance(QUIET - 1);
    expect(settled()).toHaveLength(0);
    clock.advance(1);
    clock.advance(60_000);

    expect(settled()).toEqual([
      {
        type: 'settled',
        projectRoot: '/proj',
        sessionId: 'sess-1',
        stopReceivedAt: iso(500),
        settledAt: iso(500 + QUIET),
      },
    ]);
    expect(events.map((e) => e.type)).toEqual(['settling', 'settled']);
    expect(detector.state).toBe('idle');
    expect(watchers.open).toHaveLength(0);
    expect(clock.pendingTimers).toBe(0);
  });

  it('a file change restarts the timer: it settles later, not earlier', () => {
    const { clock, watchers, detector, settled, events } = setupDetector();
    detector.stop('s');
    clock.advance(800);
    watchers.last.emit('src/app.ts');
    clock.advance(QUIET - 1); // 1799 ms after the stop: the original deadline passed long ago
    expect(settled()).toHaveLength(0);
    clock.advance(1);
    expect(settled()).toHaveLength(1);
    expect(settled()[0]).toMatchObject({ stopReceivedAt: iso(0), settledAt: iso(800 + QUIET) });
    expect(events.filter((e) => e.type === 'restarted')).toEqual([
      { type: 'restarted', projectRoot: '/proj', reason: 'change', path: 'src/app.ts' },
    ]);
  });

  it('a null filename counts as a change', () => {
    const { clock, watchers, detector, settled } = setupDetector();
    detector.stop('s');
    clock.advance(900);
    watchers.last.emit(null);
    clock.advance(QUIET - 1);
    expect(settled()).toHaveLength(0);
    clock.advance(1);
    expect(settled()).toHaveLength(1);
  });

  it('changes under .git/ and node_modules/ do not restart the timer', () => {
    const { clock, watchers, detector, settled } = setupDetector();
    detector.stop('s');
    clock.advance(900);
    for (const path of ['.git/index.lock', '.git', 'node_modules/x/y.js', 'packages/a/node_modules/z', 'sub/.git/HEAD', String.raw`.git\objects`]) {
      watchers.last.emit(path);
    }
    clock.advance(100);
    expect(settled()).toHaveLength(1);
    expect(settled()[0]).toMatchObject({ settledAt: iso(QUIET) });
  });

  it('only whole .git / node_modules path segments are ignored', () => {
    expect(isIgnoredPath('.gitignore')).toBe(false);
    expect(isIgnoredPath('.github/workflows/ci.yml')).toBe(false);
    expect(isIgnoredPath('my_node_modules/a')).toBe(false);
    expect(isIgnoredPath('src/.git/config')).toBe(true);
  });

  it('a prompt-submit cancels, and nothing settles afterwards', () => {
    const { clock, watchers, detector, settled, events } = setupDetector();
    detector.stop('s');
    clock.advance(400);
    const watcher = watchers.last;
    detector.promptSubmit();
    expect(detector.state).toBe('idle');
    expect(watcher.closed).toBe(true);
    expect(clock.pendingTimers).toBe(0);
    watcher.emit('late.txt'); // closed watchers deliver nothing
    clock.advance(10 * QUIET);
    expect(settled()).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(['settling', 'cancelled']);
  });

  it('a prompt-submit while idle does nothing', () => {
    const { detector, events } = setupDetector();
    detector.promptSubmit();
    expect(events).toEqual([]);
  });

  it('three stops coalesce into one settle; stopReceivedAt is the first stop, session is the latest', () => {
    const { clock, detector, settled, events } = setupDetector();
    detector.stop('s1');
    clock.advance(300);
    detector.stop('s2');
    clock.advance(300);
    detector.stop(undefined);
    clock.advance(QUIET - 1);
    expect(settled()).toHaveLength(0);
    clock.advance(1);
    clock.advance(10 * QUIET);

    expect(settled()).toEqual([
      { type: 'settled', projectRoot: '/proj', sessionId: 's2', stopReceivedAt: iso(0), settledAt: iso(600 + QUIET) },
    ]);
    expect(events.map((e) => e.type)).toEqual(['settling', 'restarted', 'restarted', 'settled']);
  });

  it('can settle again after settling (fresh stopReceivedAt, a new watcher)', () => {
    const { clock, watchers, detector, settled } = setupDetector();
    detector.stop('s1');
    clock.advance(QUIET);
    clock.advance(5000);
    detector.stop('s2');
    clock.advance(QUIET);
    expect(settled().map((e) => (e as { stopReceivedAt: string }).stopReceivedAt)).toEqual([iso(0), iso(QUIET + 5000)]);
    expect(watchers.created).toHaveLength(2);
    expect(watchers.open).toHaveLength(0);
  });

  it('dispose closes the watcher and the timer without emitting', () => {
    const { clock, watchers, detector, events } = setupDetector();
    detector.stop('s');
    detector.dispose();
    expect(watchers.open).toHaveLength(0);
    expect(clock.pendingTimers).toBe(0);
    clock.advance(10 * QUIET);
    expect(events.map((e) => e.type)).toEqual(['settling']);
  });

  it('still settles on the timer alone if the watcher cannot be started', () => {
    const clock = new FakeClock();
    const logs: string[] = [];
    const events: SettleEvent[] = [];
    const detector = new SettleDetector({
      projectRoot: '/proj',
      quietMs: QUIET,
      clock,
      watcherFactory: () => {
        throw new Error('EMFILE');
      },
      onEvent: (e) => events.push(e),
      onLog: (m) => logs.push(m),
    });
    detector.stop('s');
    clock.advance(QUIET);
    expect(events.map((e) => e.type)).toEqual(['settling', 'settled']);
    expect(logs[0]).toContain('EMFILE');
  });
});

describe('SettleManager', () => {
  function setupManager() {
    const clock = new FakeClock();
    const watchers = new FakeWatchers();
    const events: SettleEvent[] = [];
    const logs: string[] = [];
    const manager = new SettleManager({
      quietMs: QUIET,
      clock,
      watcherFactory: watchers.factory,
      onEvent: (e) => events.push(e),
      onLog: (m) => logs.push(m),
    });
    return { clock, watchers, events, logs, manager };
  }
  const ev = (kind: HookEvent['kind'], extra: Partial<HookEvent> = {}): HookEvent => ({
    kind,
    hookEventName: { stop: 'Stop', 'subagent-stop': 'SubagentStop', 'prompt-submit': 'UserPromptSubmit', other: 'StopFailure' }[kind],
    ...extra,
  });

  it('a cwd in a subfolder resolves to the repo root', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'deep/er/file.txt', 'x');
    const { clock, watchers, events, manager } = setupManager();

    await manager.handle(ev('stop', { cwd: join(repo, 'deep', 'er'), sessionId: 's' }));
    const root = realpathSync(repo);
    expect(watchers.last.root).toBe(root);
    clock.advance(QUIET);
    expect(events.find((e) => e.type === 'settled')).toMatchObject({ projectRoot: root, sessionId: 's' });
    manager.dispose();
  });

  it('stops from different subfolders of one repo share one detector', async () => {
    const repo = createRepo();
    writeRepoFile(repo, 'a/x.txt', 'x');
    writeRepoFile(repo, 'b/y.txt', 'y');
    const { clock, watchers, events, manager } = setupManager();
    await manager.handle(ev('stop', { cwd: join(repo, 'a') }));
    clock.advance(100);
    await manager.handle(ev('stop', { cwd: join(repo, 'b') }));
    clock.advance(QUIET);
    expect(watchers.created).toHaveLength(1);
    expect(events.filter((e) => e.type === 'settled')).toHaveLength(1);
    manager.dispose();
  });

  it('a subagent-stop or other event alone never settles or starts watching', async () => {
    const repo = createRepo();
    const { clock, watchers, events, logs, manager } = setupManager();
    await manager.handle(ev('subagent-stop', { cwd: repo }));
    await manager.handle(ev('other', { cwd: repo }));
    clock.advance(10 * QUIET);
    expect(events).toEqual([]);
    expect(watchers.created).toHaveLength(0);
    expect(logs).toHaveLength(2);
  });

  it('a subagent-stop during a settle does not change its timing', async () => {
    const repo = createRepo();
    const { clock, events, manager } = setupManager();
    await manager.handle(ev('stop', { cwd: repo }));
    clock.advance(600);
    await manager.handle(ev('subagent-stop', { cwd: repo }));
    clock.advance(QUIET - 600);
    expect(events.filter((e) => e.type === 'settled')).toHaveLength(1);
    manager.dispose();
  });

  it('events without a cwd, or with a cwd outside any git repo, are logged and ignored', async () => {
    const { clock, events, logs, manager } = setupManager();
    await manager.handle(ev('stop'));
    await manager.handle(ev('stop', { cwd: makeTempDir('riron-nogit-') }));
    await manager.handle(ev('stop', { cwd: '/definitely/not/a/real/path' }));
    clock.advance(10 * QUIET);
    expect(events).toEqual([]);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain('without cwd');
    expect(logs[1]).toContain('not in a git repository');
  });

  it('keeps events in arrival order: a prompt-submit right after a stop cancels it', async () => {
    const repo = createRepo();
    const { clock, events, manager } = setupManager();
    void manager.handle(ev('stop', { cwd: repo }));
    await manager.handle(ev('prompt-submit', { cwd: repo }));
    clock.advance(10 * QUIET);
    expect(events.map((e) => e.type)).toEqual(['settling', 'cancelled']);
  });

  it('dispose closes every watcher and ignores later events', async () => {
    const repoA = createRepo();
    const repoB = createRepo();
    const { watchers, events, manager } = setupManager();
    await manager.handle(ev('stop', { cwd: repoA }));
    await manager.handle(ev('stop', { cwd: repoB }));
    expect(watchers.open).toHaveLength(2);
    manager.dispose();
    expect(watchers.open).toHaveLength(0);
    await manager.handle(ev('stop', { cwd: repoA }));
    expect(watchers.created).toHaveLength(2);
    expect(events.filter((e) => e.type === 'settling')).toHaveLength(2);
  });
});
