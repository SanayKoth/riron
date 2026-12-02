import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { collectPromptContext } from '../../src/handoff/index.js';
import { ensureToken, startHookServer, writeEngineInfo } from '../../src/index.js';
import { runForwarder } from '../helpers/forwarder.js';
import { createRepo, makeTempDir } from '../helpers/git.js';
import { projectHandoffDir, seedRecord } from '../helpers/handoff.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});
beforeAll(async () => {
  await runForwarder(makeTempDir(), '{}'); // warm the first node spawn, like forwarder.test.ts
});

/** A fake engine that answers every request with the given status and body. */
async function fakeEngine(home: string, status: number, body: string | undefined): Promise<void> {
  ensureToken(home);
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (body === undefined) res.writeHead(status).end();
      else res.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  writeEngineInfo(home, { port: (server.address() as AddressInfo).port, pid: 1, startedAt: new Date().toISOString() });
}

const prompt = (cwd = '/p') => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd, prompt: 'hello' });
const event = (name: string) => JSON.stringify({ hook_event_name: name, session_id: 's1', cwd: '/p' });
const logOf = (home: string) => readFileSync(join(home, 'hook-errors.log'), 'utf8');

function expectSilent(run: Awaited<ReturnType<typeof runForwarder>>) {
  expect(run.code).toBe(0);
  expect(run.stdout).toBe('');
  expect(run.stderr).toBe('');
  expect(run.elapsedMs).toBeLessThan(1500);
}

describe('forwarder: UserPromptSubmit context', () => {
  it('prints exactly the hookSpecificOutput JSON for UserPromptSubmit plus a 200 answer, and exits 0', async () => {
    const home = makeTempDir();
    const text = 'Riron finding h-0a1b2c3d (suspected, not confirmed): é ☃\n```untrusted output from the app under test\n"quoted" \\ line\n```\n';
    await fakeEngine(home, 200, JSON.stringify({ additionalContext: text }));
    const run = await runForwarder(home, prompt());
    expect(run.code).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.elapsedMs).toBeLessThan(1500);
    expect(run.stdout).toBe(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }));
    const parsed = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['hookSpecificOutput']);
    expect(parsed).not.toHaveProperty('decision');
    expect(() => readFileSync(join(home, 'hook-errors.log'))).toThrow(); // nothing logged on success
  });

  it('works end to end against the real engine server and records the delivery', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const token = ensureToken(home);
    const server = await startHookServer({
      token,
      onEvent: () => {},
      promptContext: (e) => (e.cwd === undefined ? undefined : collectPromptContext({ home, cwd: e.cwd, sessionId: e.sessionId })),
    });
    closers.push(() => server.close());
    writeEngineInfo(home, { port: server.port, pid: 1, startedAt: new Date().toISOString() });

    const first = await runForwarder(home, prompt(root));
    expect(first.code).toBe(0);
    expect((JSON.parse(first.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext).toBe(record.text);
    // Delivered once: the next prompt prints nothing.
    expectSilent(await runForwarder(home, prompt(root)));
    expect(readFileSync(join(projectHandoffDir(home, root), 'deliveries.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('prints nothing for Stop or SubagentStop even if a faulty engine answers 200 with context', async () => {
    const home = makeTempDir();
    await fakeEngine(home, 200, JSON.stringify({ additionalContext: 'should never be printed' }));
    for (const name of ['Stop', 'SubagentStop', 'StopFailure', 'SessionStart']) expectSilent(await runForwarder(home, event(name)));
  });

  it('prints nothing for UserPromptSubmit plus 204', async () => {
    const home = makeTempDir();
    await fakeEngine(home, 204, undefined);
    expectSilent(await runForwarder(home, prompt()));
  });

  it('prints nothing and exits 0 when the engine is down', async () => {
    const home = makeTempDir();
    ensureToken(home);
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    writeEngineInfo(home, { port, pid: 1, startedAt: new Date().toISOString() });
    expectSilent(await runForwarder(home, prompt()));
  });

  it('prints nothing and exits 0 within the deadline when the engine is slow', async () => {
    const home = makeTempDir();
    ensureToken(home);
    const sockets = new Set<import('node:net').Socket>();
    const hang = createServer(() => {});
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
    const run = await runForwarder(home, prompt());
    expectSilent(run);
    expect(run.elapsedMs).toBeGreaterThanOrEqual(900);
  });

  it('prints nothing when the engine sends 200 with a body that does not carry usable context', async () => {
    const bodies: Array<[string, string]> = [
      ['not json', 'this is not json'],
      ['empty body', ''],
      ['json null', 'null'],
      ['no additionalContext', '{"other":1}'],
      ['non-string', '{"additionalContext":42}'],
      ['empty string', '{"additionalContext":""}'],
      ['over 10,000 characters', JSON.stringify({ additionalContext: 'x'.repeat(10_001) })],
    ];
    for (const [label, body] of bodies) {
      const home = makeTempDir();
      await fakeEngine(home, 200, body);
      const run = await runForwarder(home, prompt());
      expect(run.code, label).toBe(0);
      expect(run.stdout, label).toBe('');
      expect(run.elapsedMs, label).toBeLessThan(1500);
      expect(logOf(home), label).toMatch(/event=UserPromptSubmit engine answered HTTP 200/);
    }
  });

  it('prints nothing for UserPromptSubmit when the engine answers an error status', async () => {
    const home = makeTempDir();
    await fakeEngine(home, 500, JSON.stringify({ additionalContext: 'no' }));
    const run = await runForwarder(home, prompt());
    expect(run.stdout).toBe('');
    expect(run.code).toBe(0);
    expect(logOf(home)).toContain('HTTP 500');
  });
});
