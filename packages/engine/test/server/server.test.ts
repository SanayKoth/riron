import { afterEach, describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES, startHookServer } from '../../src/index.js';
import type { HookEvent, HookServer } from '../../src/index.js';
import { send } from '../helpers/http.js';

const TOKEN = 'a'.repeat(64);
const servers: HookServer[] = [];

async function start(onEvent: (e: HookEvent) => void = () => {}, onError?: (e: unknown) => void) {
  const server = await startHookServer({ token: TOKEN, onEvent, onError });
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const good = { 'X-Riron-Token': TOKEN, 'Content-Type': 'application/json' };
const stopBody = JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', cwd: '/p' });
const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('hook server', () => {
  it('listens on 127.0.0.1 on an ephemeral port', async () => {
    const server = await start();
    expect(server.address().address).toBe('127.0.0.1');
    expect(server.address().port).toBe(server.port);
    expect(server.port).toBeGreaterThan(0);
  });

  it('401 without a token, with a wrong token and with a wrong token of the right length', async () => {
    const server = await start();
    const post = (headers: Record<string, string>) => send(server.port, { headers, body: stopBody });
    expect((await post({})).status).toBe(401);
    expect((await post({ 'X-Riron-Token': 'nope' })).status).toBe(401);
    expect((await post({ 'X-Riron-Token': 'b'.repeat(64) })).status).toBe(401);
    expect((await post({ 'X-Riron-Token': '' })).status).toBe(401);
  });

  it('403 for any Origin header, even with a valid token (checked before the token)', async () => {
    const events: HookEvent[] = [];
    const server = await start((e) => events.push(e));
    const withOrigin = await send(server.port, {
      headers: { ...good, Origin: 'http://evil.example' },
      body: stopBody,
    });
    expect(withOrigin.status).toBe(403);
    const originNoToken = await send(server.port, { headers: { Origin: 'null' }, body: stopBody });
    expect(originNoToken.status).toBe(403);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toHaveLength(0);
  });

  it('413 for a body over the limit (declared and streamed), and accepts one at the limit', async () => {
    const events: HookEvent[] = [];
    const server = await start((e) => events.push(e));

    const big = Buffer.alloc(MAX_BODY_BYTES + 1, 0x61);
    expect((await send(server.port, { headers: good, body: big })).status).toBe(413);

    // No Content-Length: chunked, so the limit has to be enforced while streaming.
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: server.port, method: 'POST', path: '/hooks/claude', headers: { ...good, 'Transfer-Encoding': 'chunked' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.write(Buffer.alloc(MAX_BODY_BYTES / 2, 0x61));
      req.write(Buffer.alloc(MAX_BODY_BYTES / 2 + 10, 0x61));
      req.end();
    });
    expect(status).toBe(413);

    // Exactly at the limit is accepted by the size check (then rejected as non-JSON: 400).
    const atLimit = Buffer.alloc(MAX_BODY_BYTES, 0x20);
    expect((await send(server.port, { headers: good, body: atLimit })).status).toBe(400);
    expect(events).toHaveLength(0);
  });

  it('405 for GET on the hook path and 404 for any other path', async () => {
    const server = await start();
    const get = await send(server.port, { method: 'GET', headers: good });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST');
    expect((await send(server.port, { path: '/other', headers: good, body: stopBody })).status).toBe(404);
    expect((await send(server.port, { method: 'GET', path: '/', headers: good })).status).toBe(404);
  });

  it('400 for invalid JSON, non-object bodies and a missing or non-string hook_event_name', async () => {
    const events: HookEvent[] = [];
    const server = await start((e) => events.push(e));
    const post = (body: string) => send(server.port, { headers: good, body });
    expect((await post('{not json')).status).toBe(400);
    expect((await post('')).status).toBe(400);
    expect((await post('"Stop"')).status).toBe(400);
    expect((await post('null')).status).toBe(400);
    expect((await post('[{"hook_event_name":"Stop"}]')).status).toBe(400);
    expect((await post('{"session_id":"x"}')).status).toBe(400);
    expect((await post('{"hook_event_name":42}')).status).toBe(400);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toHaveLength(0);
  });

  it('204 for a valid Stop and emits the normalized event', async () => {
    const events: HookEvent[] = [];
    const server = await start((e) => events.push(e));
    const res = await send(server.port, {
      headers: good,
      body: JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 's1',
        cwd: '/p',
        transcript_path: '/t.jsonl',
        stop_hook_active: false,
        last_assistant_message: 'done',
        unknown_future_field: { a: 1 },
      }),
    });
    expect(res.status).toBe(204);
    await waitFor(() => events.length > 0);
    expect(events).toEqual([
      {
        kind: 'stop',
        hookEventName: 'Stop',
        sessionId: 's1',
        cwd: '/p',
        transcriptPath: '/t.jsonl',
        stopHookActive: false,
        lastAssistantMessage: 'done',
      },
    ]);
  });

  it('normalizes event kinds and drops wrong-typed optional fields instead of failing', async () => {
    const events: HookEvent[] = [];
    const server = await start((e) => events.push(e));
    const names = ['SubagentStop', 'UserPromptSubmit', 'StopFailure', 'PreToolUse'];
    for (const name of names) {
      const body = JSON.stringify({ hook_event_name: name, session_id: 7, cwd: ['x'], agent_type: 'Explore', stop_hook_active: 'yes' });
      expect((await send(server.port, { headers: good, body })).status).toBe(204);
    }
    await waitFor(() => events.length === names.length);
    expect(events.map((e) => [e.kind, e.hookEventName])).toEqual([
      ['subagent-stop', 'SubagentStop'],
      ['prompt-submit', 'UserPromptSubmit'],
      ['other', 'StopFailure'],
      ['other', 'PreToolUse'],
    ]);
    for (const e of events) {
      expect(e.sessionId).toBeUndefined();
      expect(e.cwd).toBeUndefined();
      expect(e.stopHookActive).toBeUndefined();
      expect(e.agentType).toBe('Explore');
    }
  });

  it('answers 204 before processing, and survives a throwing or rejecting handler', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const server = await start(
      () => {
        calls++;
        if (calls === 1) throw new Error('sync boom');
        return Promise.reject(new Error('async boom'));
      },
      (e) => errors.push(e),
    );
    expect((await send(server.port, { headers: good, body: stopBody })).status).toBe(204);
    expect((await send(server.port, { headers: good, body: stopBody })).status).toBe(204);
    await waitFor(() => errors.length === 2);
    expect(errors.map((e) => (e as Error).message)).toEqual(['sync boom', 'async boom']);
    expect((await send(server.port, { headers: good, body: stopBody })).status).toBe(204);
  });
});
