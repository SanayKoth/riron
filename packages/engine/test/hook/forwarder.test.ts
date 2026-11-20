import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES, ensureToken, startHookServer, writeEngineInfo } from '../../src/index.js';
import type { HookEvent } from '../../src/index.js';
import { runForwarder } from '../helpers/forwarder.js';
import { makeTempDir } from '../helpers/git.js';

const closers: Array<() => Promise<void>> = [];

// A cold first `node` spawn (disk cache, type-stripper load) can be several times slower than
// later ones on a small machine. Warm it up so the timing assertions measure the forwarder.
beforeAll(async () => {
  await runForwarder(makeTempDir(), '{}');
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const payload = JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', cwd: '/p' });
const logOf = (home: string) => readFileSync(join(home, 'hook-errors.log'), 'utf8');

function expectQuietSuccessExit(run: Awaited<ReturnType<typeof runForwarder>>) {
  expect(run.code).toBe(0);
  expect(run.stdout).toBe('');
  expect(run.elapsedMs).toBeLessThan(1500);
}

describe('riron-hook forwarder', () => {
  it('exits 0 quietly and logs when engine.json is missing', async () => {
    const home = makeTempDir();
    const run = await runForwarder(home, payload);
    expectQuietSuccessExit(run);
    const lines = logOf(home).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z event=Stop /);
    expect(lines[0]).toContain('engine.json');
  });

  it('exits 0 quietly and logs when the port is closed (connection refused)', async () => {
    const home = makeTempDir();
    ensureToken(home);
    // Grab a free port, then close it again so nothing listens there.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    writeEngineInfo(home, { port, pid: 1, startedAt: new Date().toISOString() });

    const run = await runForwarder(home, payload);
    expectQuietSuccessExit(run);
    expect(logOf(home)).toMatch(/event=Stop request failed: .*ECONNREFUSED/);
  });

  it('exits 0 within the deadline and logs when the server accepts but never responds', async () => {
    const home = makeTempDir();
    ensureToken(home);
    const sockets = new Set<import('node:net').Socket>();
    const hang: Server = createServer(() => {
      /* never respond */
    });
    hang.on('connection', (s) => sockets.add(s));
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    closers.push(
      () =>
        new Promise<void>((r) => {
          for (const s of sockets) s.destroy();
          hang.close(() => r());
        }),
    );
    writeEngineInfo(home, { port: (hang.address() as AddressInfo).port, pid: 1, startedAt: new Date().toISOString() });

    const run = await runForwarder(home, payload);
    expectQuietSuccessExit(run);
    expect(run.elapsedMs).toBeGreaterThanOrEqual(900);
    expect(logOf(home)).toMatch(/event=Stop deadline exceeded/);
  });

  it('logs a non-204 answer, such as a wrong token', async () => {
    const home = makeTempDir();
    writeFileSync(join(home, 'token'), 'c'.repeat(64));
    const server = await startHookServer({ token: 'd'.repeat(64), onEvent: () => {} });
    closers.push(() => server.close());
    writeEngineInfo(home, { port: server.port, pid: 1, startedAt: new Date().toISOString() });

    const run = await runForwarder(home, payload);
    expectQuietSuccessExit(run);
    expect(logOf(home)).toContain('HTTP 401');
  });

  it('logs unparseable stdin without an event name, and still exits 0', async () => {
    const home = makeTempDir();
    const run = await runForwarder(home, 'not json');
    expectQuietSuccessExit(run);
    expect(logOf(home)).toMatch(/ event=- /);
  });

  it('drops stdin over the size cap, logs it and exits 0', async () => {
    const home = makeTempDir();
    const run = await runForwarder(home, Buffer.alloc(MAX_BODY_BYTES + 10, 0x61));
    expectQuietSuccessExit(run);
    expect(logOf(home)).toContain('larger than');
  });

  it('truncates hook-errors.log when it is over 1 MB before writing', async () => {
    const home = makeTempDir();
    writeFileSync(join(home, 'hook-errors.log'), 'x'.repeat(1024 * 1024 + 1));
    const run = await runForwarder(home, payload);
    expectQuietSuccessExit(run);
    const log = logOf(home);
    expect(log.length).toBeLessThan(1000);
    expect(log).toContain('engine.json');
  });

  it('stays silent and exits 0 even when it cannot write its log', async () => {
    const run = await runForwarder(join(makeTempDir(), 'does-not-exist'), payload);
    expectQuietSuccessExit(run);
    expect(run.stderr).toBe('');
  });

  it('delivers the exact payload bytes with the correct token to a real server', async () => {
    const home = makeTempDir();
    const token = ensureToken(home);
    const seen: { body: string; token: string | undefined; contentType: string | undefined; path: string | undefined } = {
      body: '',
      token: undefined,
      contentType: undefined,
      path: undefined,
    };
    const raw = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.body = Buffer.concat(chunks).toString('utf8');
        seen.token = req.headers['x-riron-token'] as string | undefined;
        seen.contentType = req.headers['content-type'];
        seen.path = req.url;
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => raw.close(() => r())));
    writeEngineInfo(home, { port: (raw.address() as AddressInfo).port, pid: 1, startedAt: new Date().toISOString() });

    // Odd whitespace and non-ASCII on purpose: the bytes must pass through untouched.
    const exact = '{ "hook_event_name" : "UserPromptSubmit",\n  "prompt": "héllo ☃",  "x":1 }\n';
    const run = await runForwarder(home, exact);
    expectQuietSuccessExit(run);
    expect(seen.body).toBe(exact);
    expect(seen.token).toBe(token);
    expect(seen.contentType).toBe('application/json');
    expect(seen.path).toBe('/hooks/claude');
    expect(() => readFileSync(join(home, 'hook-errors.log'))).toThrow(); // nothing logged on success
  });

  it('is accepted by the real hook server and arrives as a normalized event', async () => {
    const home = makeTempDir();
    const token = ensureToken(home);
    const events: HookEvent[] = [];
    const server = await startHookServer({ token, onEvent: (e) => void events.push(e) });
    closers.push(() => server.close());
    writeEngineInfo(home, { port: server.port, pid: 1, startedAt: new Date().toISOString() });

    expectQuietSuccessExit(await runForwarder(home, payload));
    for (let i = 0; i < 100 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual([{ kind: 'stop', hookEventName: 'Stop', sessionId: 's1', cwd: '/p' }]);
  });
});
