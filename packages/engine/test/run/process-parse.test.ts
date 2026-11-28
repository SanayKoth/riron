import { describe, expect, it } from 'vitest';
import { TreeTracker, findTreePids, parsePsOutput } from '../../src/run/process.js';
import { LOG_CAP_BYTES, LOG_HEAD_BYTES, LogBuffer } from '../../src/run/log-buffer.js';

const SAMPLE = `    1     0     1  11264
  412     1   412  90112
  500   412   412  40960
  501   500   412   2048
  777     1   777   8192
  778   777   778   1024
  900     1   900   5120
 1234     1  1234 123456
garbage line
`;

describe('parsePsOutput', () => {
  it('parses pid, ppid, pgid and rss columns and skips lines that do not fit', () => {
    const procs = parsePsOutput(SAMPLE);
    expect(procs).toHaveLength(8);
    expect(procs[0]).toEqual({ pid: 1, ppid: 0, pgid: 1, rssKb: 11264 });
    expect(procs[3]).toEqual({ pid: 501, ppid: 500, pgid: 412, rssKb: 2048 });
    expect(procs[7]).toEqual({ pid: 1234, ppid: 1, pgid: 1234, rssKb: 123456 });
  });

  it('returns nothing for empty output', () => {
    expect(parsePsOutput('')).toEqual([]);
  });
});

describe('findTreePids and TreeTracker', () => {
  const procs = parsePsOutput(SAMPLE);

  it('finds descendants via ppid and members via pgid', () => {
    expect([...findTreePids(procs, 412, 412)].sort()).toEqual([412, 500, 501].sort());
  });

  it('includes group members whose parent is gone', () => {
    const orphaned = parsePsOutput(' 10 1 10 100\n 11 1 10 200\n 12 11 12 50\n');
    expect([...findTreePids(orphaned, 10, 10)].sort()).toEqual([10, 11, 12]);
  });

  it('ignores a root that is not running', () => {
    expect(findTreePids(procs, 4242, 4242).size).toBe(0);
  });

  it('remembers pids from earlier polls (daemonized grandchild) until they vanish', () => {
    const tracker = new TreeTracker(10, 10);
    const first = parsePsOutput(' 10 1 10 100\n 11 10 10 200\n 12 11 12 50\n');
    expect(tracker.observe(first)).toBe(350);
    // 11 exited; 12 was re-parented to 1 and left the group, so it is no longer in the tree.
    const second = parsePsOutput(' 10 1 10 100\n 12 1 12 60\n');
    expect(findTreePids(second, 10, 10).has(12)).toBe(false);
    expect([...tracker.targets(second)].sort()).toEqual([10, 12]);
    expect(tracker.observe(second)).toBe(160);
    // 12 disappears, then pid 12 is reused by something unrelated: it must not be targeted.
    tracker.observe(parsePsOutput(' 10 1 10 100\n'));
    expect([...tracker.targets(parsePsOutput(' 10 1 10 100\n 12 1 12 999\n'))]).toEqual([10]);
  });
});

describe('LogBuffer', () => {
  it('keeps everything while under the cap', () => {
    const log = new LogBuffer();
    log.append(Buffer.from('hello '));
    log.append(Buffer.from('world\n'));
    expect(log.toString()).toBe('hello world\n');
    expect(log.truncated).toBe(false);
  });

  it('keeps the first 256 KB and the latest bytes, and marks the cut', () => {
    const log = new LogBuffer();
    log.append(Buffer.from(`START${'a'.repeat(LOG_HEAD_BYTES)}`));
    for (let i = 0; i < 40; i++) log.append(Buffer.from(`${String(i).padStart(2, '0')}${'b'.repeat(62 * 1024)}\n`));
    log.append(Buffer.from('THE-END\n'));
    const text = log.toString();
    expect(log.truncated).toBe(true);
    expect(log.totalBytes).toBe(LOG_CAP_BYTES);
    expect(text.startsWith('START')).toBe(true);
    expect(text).toMatch(/\[\.\.\. \d+ bytes cut \.\.\.\]/);
    expect(text.endsWith('THE-END\n')).toBe(true);
    expect(text).not.toContain('00bbbb'); // early middle chunks were dropped
    expect(text.length).toBeLessThan(LOG_CAP_BYTES + 100);
  });

  it('tailText returns the last lines', () => {
    const log = new LogBuffer();
    log.append(Buffer.from(Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n') + '\n'));
    expect(log.tailText(3)).toBe('line 7\nline 8\nline 9\n');
  });
});
