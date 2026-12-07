import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { runCommand, signalOfExitCode } from '../../src/run/index.js';
import { listDirFull } from '../helpers/gitdir.js';
import { SECRET_BASE_ENV, makeRunSetup, pidAlive, waitFor, waitUntilDead } from '../helpers/run.js';

const node = process.execPath;
const execFileAsync = promisify(execFile);
const run = (setup: ReturnType<typeof makeRunSetup>, script: string, extra: Record<string, unknown> = {}) =>
  runCommand({ home: setup.home, exportDir: setup.exportDir, projectRoot: setup.projectRoot, command: [node, '-e', script], timeoutMs: 20_000, baseEnv: SECRET_BASE_ENV, ...extra });

describe('runCommand', () => {
  it('runs to its exit and reports the code, the duration and the output', async () => {
    const setup = makeRunSetup();
    const done = await run(setup, 'console.log("hello"); console.error("oops"); process.exit(3)');
    expect(done.endReason).toBe('exited');
    expect(done.exitCode).toBe(3);
    expect(done.signal).toBeNull();
    expect(done.durationMs).toBeGreaterThan(0);
    expect(done.outputTail.join('\n')).toContain('hello');
    expect(done.outputTail.join('\n')).toContain('oops');
    expect(done.leftoverPids).toEqual([]);
    expect(done.suspendedMs).toBe(0);
    expect(existsSync(done.runDir)).toBe(false); // the run copy is removed
  });

  it('keeps the last 200 lines of output', async () => {
    const setup = makeRunSetup();
    const done = await run(setup, 'for (let i = 1; i <= 500; i++) console.log("line " + i)');
    expect(done.outputTail).toHaveLength(200);
    expect(done.outputTail[0]).toBe('line 301');
    expect(done.outputTail.at(-1)).toBe('line 500');
  });

  it('runs in the run copy with the allowlisted environment: no secret is inherited', async () => {
    const setup = makeRunSetup();
    const done = await run(setup, 'console.log(JSON.stringify({ cwd: process.cwd(), env: process.env }))');
    const printed = JSON.parse(done.outputTail.join('\n')) as { cwd: string; env: Record<string, string> };
    expect(printed.cwd.endsWith(join('runs', done.runId, 'app'))).toBe(true);
    expect(printed.env.CI).toBe('1');
    expect(printed.env.NO_COLOR).toBe('1');
    expect(printed.env.FORCE_COLOR).toBe('0');
    expect(printed.env.PATH).toBe(SECRET_BASE_ENV.PATH);
    expect(printed.env.HOME?.startsWith(setup.home)).toBe(true);
    expect(Object.keys(printed.env)).not.toContain('ANTHROPIC_API_KEY');
    expect(Object.keys(printed.env)).not.toContain('GITHUB_TOKEN');
    expect(JSON.stringify(printed.env)).not.toMatch(/sk-test-anthropic-secret|test-aws-secret|ghp_test_github_secret/);
    expect(printed.env.PORT).toBeUndefined();
  });

  it('writes only in the run copy: the project listing, node_modules included, is identical afterwards', async () => {
    const setup = makeRunSetup();
    const before = listDirFull(setup.projectRoot);
    const exportBefore = listDirFull(setup.exportDir);
    const done = await run(
      setup,
      'const fs = require("fs"); fs.mkdirSync("dist"); fs.writeFileSync("dist/out.js", "x"); fs.writeFileSync("tsconfig.tsbuildinfo", "{}"); fs.writeFileSync("node_modules/fake-mod/cache.json", "{}"); fs.writeFileSync(process.env.HOME + "/.cache", "x");',
    );
    expect(done.exitCode).toBe(0);
    expect(listDirFull(setup.projectRoot)).toEqual(before);
    expect(listDirFull(setup.exportDir)).toEqual(exportBefore);
  });

  describe('why it ended', () => {
    it('riron-timeout: the whole process tree is killed, no process is left', async () => {
      const setup = makeRunSetup();
      const script =
        'const { spawn } = require("child_process"); const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "inherit" }); console.log("child " + c.pid); setInterval(()=>{},1000)';
      const done = await run(setup, script, { timeoutMs: 1500 });
      expect(done.endReason).toBe('riron-timeout');
      expect(done.exitCode).toBeNull();
      expect(done.durationMs).toBeGreaterThanOrEqual(1400);
      const childPid = Number(/child (\d+)/.exec(done.outputTail.join('\n'))?.[1]);
      expect(childPid).toBeGreaterThan(0);
      await waitUntilDead(childPid);
      expect(pidAlive(childPid)).toBe(false);
      expect(done.leftoverPids).toEqual([]);
    });

    it('riron-memory-limit: reports the peak memory and kills the tree', async () => {
      const setup = makeRunSetup();
      const done = await run(setup, 'const big = Buffer.alloc(300 * 1024 * 1024, 1); console.log(big.length); setInterval(()=>{},1000)', { memoryLimitMb: 150, pollMs: 100, timeoutMs: 30_000 });
      expect(done.endReason).toBe('riron-memory-limit');
      expect(done.peakRssMb).toBeGreaterThan(150);
      expect(done.leftoverPids).toEqual([]);
    });

    it('peak memory of a command that ends by itself is reported', async () => {
      const setup = makeRunSetup();
      const done = await run(setup, 'const big = Buffer.alloc(120 * 1024 * 1024, 1); setTimeout(() => { console.log(big.length); }, 1200)', { pollMs: 100 });
      expect(done.endReason).toBe('exited');
      expect(done.peakRssMb).toBeGreaterThan(100);
    });

    it('killed-externally: a signal sent from outside while the command runs', async () => {
      const setup = makeRunSetup();
      const marker = `riron_external_kill_${Date.now()}`;
      const pending = run(setup, `/* ${marker} */ setInterval(() => {}, 1000)`, { pollMs: 100 });
      let target = 0;
      await waitFor(async () => {
        const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pid=,command=']);
        const line = stdout.split('\n').find((entry) => entry.includes(marker) && !entry.includes('/bin/ps'));
        target = line === undefined ? 0 : Number(line.trim().split(/\s+/)[0]);
        return target > 0;
      }, 10_000);
      process.kill(target, 'SIGKILL');
      const done = await pending;
      expect(done.endReason).toBe('killed-externally');
      expect(done.signal).toBe('SIGKILL');
      expect(done.leftoverPids).toEqual([]);
    }, 30_000);

    it('killed-externally: the command kills itself with SIGKILL (a signal Riron did not send)', async () => {
      const setup = makeRunSetup();
      const done = await run(setup, 'process.kill(process.pid, "SIGKILL")');
      expect(done.endReason).toBe('killed-externally');
      expect(done.signal).toBe('SIGKILL');
    });

    it('killed-externally: a shell-style exit code 128 + signal (what a package manager reports)', async () => {
      const setup = makeRunSetup();
      const done = await run(setup, 'process.exit(137)');
      expect(done.endReason).toBe('killed-externally');
      expect(done.signal).toBe('SIGKILL');
      expect(done.exitCode).toBe(137);
      expect(signalOfExitCode(137)).toBe('SIGKILL');
      expect(signalOfExitCode(1)).toBeNull();
      expect(signalOfExitCode(128)).toBeNull();
      expect(signalOfExitCode(null)).toBeNull();
    });

    it('a normal non-zero exit is "exited", never "killed-externally"', async () => {
      const setup = makeRunSetup();
      expect((await run(setup, 'process.exit(1)')).endReason).toBe('exited');
      expect((await run(setup, 'process.exit(2)')).endReason).toBe('exited');
    });
  });

  it('refuses without a workspace or an export', async () => {
    const setup = makeRunSetup();
    await expect(runCommand({ home: setup.home, command: [node, '-v'], timeoutMs: 1000 })).rejects.toThrow(/workspace or an exportDir/);
  });

  it('a command that cannot be started is an error, and the run copy is removed', async () => {
    const setup = makeRunSetup();
    await expect(run(setup, '', { command: ['/nonexistent/command'] })).rejects.toThrow(/could not start/);
    expect(existsSync(join(setup.home, 'runs')) ? readdirSync(join(setup.home, 'runs')) : []).toEqual([]);
  });
});

describe('runCommand: input, output and the time limit', () => {
  it('stdin is closed: a command that reads it sees the end at once instead of waiting', async () => {
    const setup = makeRunSetup();
    const done = await run(setup, 'process.stdin.resume(); process.stdin.on("end", () => { console.log("stdin ended"); });', { timeoutMs: 10_000 });
    expect(done.endReason).toBe('exited');
    expect(done.outputTail.join('\n')).toContain('stdin ended');
    expect(done.durationMs).toBeLessThan(5000);
  });

  it('floods of stdout and stderr do not block the command, and only a bounded tail is kept', async () => {
    const setup = makeRunSetup();
    // Synchronous writes to a pipe block the writer whenever the pipe is full, so this only finishes when the output is drained continuously.
    const script = [
      'const fs = require("fs");',
      'const line = Buffer.from("x".repeat(99) + "\\n");',
      'const block = Buffer.concat(Array.from({ length: 1000 }, () => line));',
      'for (let i = 0; i < 300; i++) { fs.writeSync(1, block); fs.writeSync(2, block); }', // 60 MB in all
      'console.log("flood done");',
    ].join(' ');
    const done = await run(setup, script, { timeoutMs: 60_000 });
    expect(done.endReason).toBe('exited');
    expect(done.exitCode).toBe(0);
    expect(done.outputTail).toHaveLength(200);
    expect(done.outputTail.at(-1)).toBe('flood done');
    expect(done.output.length).toBeLessThan(1_500_000); // never the whole 60 MB
  }, 90_000);

  it('the limit counts awake time on the injected clock: a hang with a 30 s limit is killed at about 30 s (the clock runs 50 times faster than real time)', async () => {
    const setup = makeRunSetup();
    const done = await run(setup, 'setInterval(() => {}, 1000)', { timeoutMs: 30_000, now: () => performance.now() * 50, tickMs: 20, suspendGapMs: 1e9 });
    expect(done.endReason).toBe('riron-timeout');
    expect(done.durationMs).toBeGreaterThanOrEqual(30_000);
    expect(done.durationMs).toBeLessThan(40_000);
    expect(done.suspendedMs).toBe(0);
  }, 30_000);

  it('time the machine spends suspended is not counted: a command that was asleep for longer than the limit is not a hang', async () => {
    const setup = makeRunSetup();
    let offset = 0;
    setTimeout(() => {
      offset += 120_000; // the clock jumps, as it does over a sleep; the command's own exit is already pending
    }, 300);
    const done = await run(setup, 'setTimeout(() => console.log("finished"), 800)', { timeoutMs: 20_000, now: () => performance.now() + offset, tickMs: 25 });
    expect(done.endReason).toBe('exited');
    expect(done.exitCode).toBe(0);
    expect(done.suspendedMs).toBeGreaterThan(100_000);
    expect(done.durationMs).toBeLessThan(5000);
    expect(done.warnings.join('\n')).toMatch(/suspended for about 1\d\d s/);
  }, 30_000);

  it('a hang still ends at the limit in awake time when the machine was suspended meanwhile', async () => {
    const setup = makeRunSetup();
    let offset = 0;
    setTimeout(() => {
      offset += 300_000;
    }, 300);
    const done = await run(setup, 'setInterval(() => {}, 1000)', { timeoutMs: 1500, now: () => performance.now() + offset, tickMs: 25 });
    expect(done.endReason).toBe('riron-timeout');
    expect(done.suspendedMs).toBeGreaterThan(250_000);
    expect(done.durationMs).toBeGreaterThanOrEqual(1500);
    expect(done.durationMs).toBeLessThan(4000);
  }, 30_000);
});
