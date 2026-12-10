import { describe, expect, it } from 'vitest';
import { startApp } from '../../src/run/index.js';
import { runProbes } from '../../src/probe/run.js';
import type { Probe } from '../../src/probe/format.js';
import { SECRET_BASE_ENV, makeRunSetup, pidAlive, portIsFree, track, waitUntilDead } from '../helpers/run.js';

const SERVER = `
const http = require('http');
http.createServer((req, res) => {
  if (req.url === '/crash') { console.log('about to crash'); process.exit(3); }
  if (req.url === '/slow') return;
  if (req.url === '/later') return setTimeout(() => res.end('late'), 900);
  if (req.url === '/redir') { res.writeHead(302, { location: '/elsewhere' }); return res.end(); }
  if (req.url === '/echo') {
    let body = '';
    req.on('data', (c) => (body += c));
    return req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ method: req.method, ct: req.headers['content-type'], body })); });
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ url: req.url }));
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
const files = {
  'package.json': JSON.stringify({ name: 'app', bin: { sleepy: 'sleepy.js', hang: 'hang.js', cat: 'cat.js', env: 'env.js', shell: 'tool.sh', sh2: 'tool2' } }),
  'sleepy.js': `setTimeout(() => console.log('done'), 900);\n`,
  'hang.js': `console.log(process.pid); setInterval(() => {}, 1000);\n`,
  'cat.js': `process.stdin.pipe(process.stdout); process.stdin.on('end', () => process.exitCode = 4);\n`,
  'env.js': `console.log(JSON.stringify({ key: process.env.ANTHROPIC_API_KEY ?? null, home: process.env.HOME, port: process.env.PORT, cwd: process.cwd() }));\n`,
  'tool.sh': '#!/bin/sh\necho hi\n',
  tool2: '#!/usr/bin/env node\nconsole.log("shebang ok");\n',
};
const recipe = { command: [process.execPath, 'server.js'], ready: { kind: 'http' as const } };
const get = (path: string, extra: Partial<Probe & { timeoutMs: number }> = {}): Probe =>
  ({ id: `get:${path}`, kind: 'http', source: 'file', request: { method: 'GET', path }, ...extra }) as Probe;
const cli = (bin: string, args: string[] = [], extra: Record<string, unknown> = {}): Probe =>
  ({ id: `cli:${bin}:${args.join('.')}`, kind: 'cli', source: 'file', command: { bin, args, ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }) }, ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }) }) as Probe;

async function start() {
  const handle = track(await startApp({ ...makeRunSetup({ serverJs: SERVER, exportFiles: files }), recipe, baseEnv: SECRET_BASE_ENV }));
  expect(handle.result.status).toBe('ready');
  return handle;
}

describe('runProbes in awake time (a simulated sleep: the injected clock jumps; nothing really sleeps)', () => {
  const sleepClock = () => {
    let offset = 0;
    return { clock: { now: () => performance.now() + offset, tickMs: 25 }, sleep: (ms: number) => void (offset += ms) };
  };

  it('an HTTP probe that spans a sleep longer than its timeout does not time out early, and records the sleep', async () => {
    const handle = await start();
    const { clock, sleep } = sleepClock();
    setTimeout(() => sleep(600_000), 200);
    const { observations } = await runProbes(handle, [get('/later', { timeoutMs: 5000 })], handle.appRoot, { recipe, clock });
    expect(observations[0]).toMatchObject({ status: 200, body: 'late' });
    expect(observations[0]?.error).toBeUndefined();
    expect(observations[0]?.suspendedMs).toBeGreaterThan(590_000);
    expect(observations[0]?.durationMs).toBeLessThan(5000); // the sleep is not part of the duration
  });

  it('an HTTP probe still times out in awake time', async () => {
    const handle = await start();
    const { clock, sleep } = sleepClock();
    setTimeout(() => sleep(600_000), 100);
    const { observations } = await runProbes(handle, [get('/slow', { timeoutMs: 800 })], handle.appRoot, { recipe, clock });
    expect(observations[0]).toMatchObject({ error: 'timeout' });
    expect(observations[0]?.durationMs).toBeGreaterThanOrEqual(700);
    expect(observations[0]?.suspendedMs).toBeGreaterThan(590_000);
  });

  it('a CLI probe that spans a sleep longer than its timeout is not killed early, and records the sleep', async () => {
    const handle = await start();
    const { clock, sleep } = sleepClock();
    setTimeout(() => sleep(600_000), 200);
    const { observations } = await runProbes(handle, [cli('sleepy', [], { timeoutMs: 5000 })], handle.appRoot, { recipe, clock });
    expect(observations[0]).toMatchObject({ exitCode: 0, stdout: 'done\n' });
    expect(observations[0]?.error).toBeUndefined();
    expect(observations[0]?.suspendedMs).toBeGreaterThan(590_000);
  });

  it('a CLI probe still times out in awake time', async () => {
    const handle = await start();
    const { clock, sleep } = sleepClock();
    setTimeout(() => sleep(600_000), 100);
    const { observations } = await runProbes(handle, [cli('hang', [], { timeoutMs: 800 })], handle.appRoot, { recipe, clock });
    expect(observations[0]).toMatchObject({ error: 'timeout', kind: 'cli' });
    expect(observations[0]?.durationMs).toBeGreaterThanOrEqual(700);
    expect(observations[0]?.suspendedMs).toBeGreaterThan(590_000);
  });
});

describe('runProbes', () => {
  it('captures status, headers, JSON, a manual redirect, a body sent with the probe, and timeouts', async () => {
    const handle = await start();
    const probes: Probe[] = [
      get('/hello?x=1'),
      get('/redir'),
      get('/slow', { timeoutMs: 300 }),
      { id: 'post', kind: 'http', source: 'file', request: { method: 'POST', path: '/echo', body: { json: { a: 1 } } } },
      { id: 'head', kind: 'http', source: 'file', request: { method: 'HEAD', path: '/hello' } },
    ];
    const { observations } = await runProbes(handle, probes, handle.appRoot, { recipe });
    expect(observations.map((o) => o.probeId)).toEqual(probes.map((p) => p.id));
    expect(observations[0]).toMatchObject({ status: 200, json: { url: '/hello?x=1' }, path: '/hello?x=1', headers: { 'content-type': 'application/json' } });
    expect(observations[0]?.headerNames).toContain('content-type');
    expect(observations[1]).toMatchObject({ status: 302, headers: { location: '/elsewhere' } });
    expect(observations[2]).toMatchObject({ error: 'timeout' });
    expect(observations[2]?.durationMs).toBeGreaterThanOrEqual(250);
    expect(observations[3]?.json).toEqual({ method: 'POST', ct: 'application/json', body: '{"a":1}' });
    expect(observations[4]).toMatchObject({ status: 200, body: '' });
    expect(observations.every((o) => o.appEnded === undefined)).toBe(true);
  });

  it('notes a crash, records the app log, and marks the rest app-ended', async () => {
    const handle = await start();
    const { observations } = await runProbes(handle, [get('/a'), get('/crash'), get('/b'), cli('cat')], handle.appRoot, { recipe });
    expect(observations[0]?.status).toBe(200);
    expect(observations[1]).toMatchObject({ error: 'connection', appEnded: true });
    expect(observations[1]?.log).toContain('about to crash');
    expect(observations[2]).toMatchObject({ error: 'app-ended', path: '/b' });
    expect(observations[3]).toMatchObject({ error: 'app-ended', kind: 'cli' });
    await handle.ended;
    expect(pidAlive(handle.pid)).toBe(false);
  });

  it('with stopOnCrash, stops at the probe during which the app ended and says where', async () => {
    const handle = await start();
    const probes = [get('/a'), get('/crash'), get('/b'), cli('cat')];
    const result = await runProbes(handle, probes, handle.appRoot, { recipe, stopOnCrash: true });
    expect(result.observations.map((o) => o.probeId)).toEqual([probes[0]?.id, probes[1]?.id]);
    expect(result.crashedAt).toBe(1);
    expect(result.observations[1]).toMatchObject({ error: 'connection', appEnded: true });
    const fine = await runProbes(await start(), [get('/a')], handle.appRoot, { recipe, stopOnCrash: true });
    expect(fine.crashedAt).toBeUndefined();
  });

  it('with stopOnCrash, an interruption still marks the rest app-ended as interrupted', async () => {
    const handle = await start();
    const abort = new AbortController();
    abort.abort();
    const { observations, crashedAt } = await runProbes(handle, [get('/a'), get('/b')], handle.appRoot, { recipe, stopOnCrash: true, signal: abort.signal });
    expect(observations.map((o) => [o.error, o.errorMessage])).toEqual([['app-ended', 'the run was interrupted'], ['app-ended', 'the run was interrupted']]);
    expect(crashedAt).toBeUndefined();
  });

  it('runs JavaScript bins with node, stdin and the stripped environment, and never through a shell', async () => {
    const handle = await start();
    const { observations } = await runProbes(
      handle,
      [cli('cat', [], { stdin: 'hello' }), cli('env'), cli('sh2', ['--version']), cli('shell'), cli('missing')],
      handle.appRoot,
      { recipe, baseEnv: SECRET_BASE_ENV },
    );
    expect(observations[0]).toMatchObject({ stdout: 'hello', exitCode: 4, signal: null });
    const env = JSON.parse(observations[1]?.stdout ?? '{}') as Record<string, string | null>;
    expect(env.key).toBeNull();
    expect(env.port).toBe(String(handle.result.port));
    expect(env.home).toBe(`${handle.runDir}/home`);
    expect(env.cwd).toContain(handle.runDir);
    expect(observations[2]).toMatchObject({ stdout: 'shebang ok\n', exitCode: 0 });
    expect(observations[3]).toMatchObject({ error: 'unsupported-bin' });
    expect(observations[3]?.errorMessage).toContain('not JavaScript');
    expect(observations[4]).toMatchObject({ error: 'unknown-bin' });
  });

  it('kills a CLI that outlives its timeout, with its process tree', async () => {
    const handle = await start();
    const { observations } = await runProbes(handle, [cli('hang', [], { timeoutMs: 400 })], handle.appRoot, { recipe });
    const [hang] = observations;
    expect(hang).toMatchObject({ error: 'timeout', kind: 'cli' });
    expect(hang?.signal).toBeTruthy();
    const pid = Number(hang?.stdout?.trim());
    expect(pid).toBeGreaterThan(1);
    await waitUntilDead(pid, 5000);
    const port = handle.result.port;
    await handle.stop();
    expect(await portIsFree(port)).toBe(true);
  });
});
