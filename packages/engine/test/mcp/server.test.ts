import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appendDelivery, readDeliveries, withdrawRecord } from '../../src/handoff/index.js';
import { createRepo, makeTempDir } from '../helpers/git.js';
import { McpClient, projectHandoffDir, seedRecord } from '../helpers/handoff.js';

const clients: McpClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.kill();
});

function start(home: string, projectDir?: string, extra: { cwd?: string } = {}): McpClient {
  const client = new McpClient({ home, projectDir, ...extra });
  clients.push(client);
  return client;
}

// A cold first `node` spawn can be slow on a small machine.
beforeAll(async () => {
  const c = new McpClient({ home: makeTempDir() });
  await c.initialize();
  c.end();
  await c.exited;
});

const tree = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort();

describe('riron-mcp: handshake', () => {
  it('answers initialize with the client version when supported, capabilities.tools and serverInfo', async () => {
    const home = makeTempDir();
    const client = start(home);
    const response = await client.initialize('2025-06-18');
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'riron', version: '0.0.0-spike' } },
    });
  });

  it('answers an unsupported or odd client version with its latest supported one', async () => {
    const client = start(makeTempDir());
    expect(((await client.initialize('2099-01-01')).result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    expect(((await client.initialize('1.0.0')).result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    expect(((await client.initialize('2024-11-05')).result as { protocolVersion: string }).protocolVersion).toBe('2024-11-05');
  });

  it('rejects initialize without a protocolVersion, and logs what the client sent to mcp.log', async () => {
    const home = makeTempDir();
    const client = start(home);
    const bad = await client.request('initialize', { capabilities: {} });
    expect((bad.error as { code: number }).code).toBe(-32602);
    await client.initialize('2025-11-25');
    const log = readFileSync(join(home, 'mcp.log'), 'utf8');
    expect(log).toMatch(/initialize protocolVersion=2025-11-25 client=test-client 9\.9\.9 capabilities=\{\}/);
    expect(statSync(join(home, 'mcp.log')).mode & 0o777).toBe(0o600);
  });

  it('answers ping before and after initialize', async () => {
    const client = start(makeTempDir());
    expect((await client.request('ping')).result).toEqual({});
    await client.initialize();
    expect((await client.request('ping')).result).toEqual({});
  });

  it('lists exactly the two tools, each with an input schema', async () => {
    const client = start(makeTempDir());
    await client.initialize();
    const tools = ((await client.request('tools/list')).result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.map((t) => t.name)).toEqual(['list_findings', 'get_finding']);
    for (const tool of tools) {
      expect(typeof tool.description).toBe('string');
      expect((tool.inputSchema as { type: string }).type).toBe('object');
    }
    expect(tools[0]!.inputSchema).toEqual({ type: 'object', additionalProperties: false });
    expect(tools[1]!.inputSchema).toMatchObject({ required: ['id'], properties: { id: { type: 'string' } } });
    for (const tool of tools) expect(tool.description).toMatch(/suspected/);
  });
});

describe('riron-mcp: errors and framing', () => {
  it('answers an unknown method with JSON-RPC method not found, and an unknown tool with invalid params', async () => {
    const client = start(makeTempDir());
    await client.initialize();
    const unknown = await client.request('resources/list');
    expect(unknown.error).toMatchObject({ code: -32601 });
    expect(unknown).not.toHaveProperty('result');
    expect((await client.request('server/discover')).error).toMatchObject({ code: -32601 });
    expect((await client.request('tools/call', { name: 'rm_rf' })).error).toMatchObject({ code: -32602, message: 'Unknown tool: rm_rf' });
    expect((await client.request('tools/call', {})).error).toMatchObject({ code: -32602 });
    expect((await client.request('tools/call')).error).toMatchObject({ code: -32602 });
  });

  it('does not crash on malformed input, and keeps answering', async () => {
    const client = start(makeTempDir());
    await client.initialize();
    const chunks = [
      '{not json\n',
      '\n',
      '   \n',
      '[1,2,3]\n',
      '"just a string"\n',
      'null\n',
      '{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}\n',
      '{"jsonrpc":"2.0","method":5}\n',
      '{"jsonrpc":"1.0","id":9,"method":"ping"}\n',
      `{"jsonrpc":"2.0","id":10,"method":"ping","params":"${'x'.repeat(100_000)}"}\n`,
      '\u0000\u0001\u0002\n',
    ];
    for (const chunk of chunks) client.raw(chunk);
    expect((await client.request('ping')).result).toEqual({});
    // Every answer to bad input is a JSON-RPC error with a null or echoed id.
    const lines = client.stdout.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const errors = lines.filter((l) => 'error' in l);
    expect(errors.length).toBeGreaterThanOrEqual(8);
    for (const e of errors) expect([-32700, -32600]).toContain((e.error as { code: number }).code);
    expect(client.child.exitCode).toBeNull();
  });

  it('handles a message split across writes and several messages in one write', async () => {
    const client = start(makeTempDir());
    const first = client.request('ping');
    client.raw('{"jsonrpc":"2.0","id":2,');
    await new Promise((r) => setTimeout(r, 30));
    client.raw('"method":"ping"}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\r\n');
    expect((await first).result).toEqual({});
    await new Promise((r) => setTimeout(r, 100));
    const ids = client.stdout.trim().split('\n').map((l) => (JSON.parse(l) as { id: number }).id);
    expect(ids).toEqual([1, 2, 3]);
  });

  it('never answers a notification, known or unknown', async () => {
    const client = start(makeTempDir());
    await client.initialize();
    const before = client.stdout;
    client.notify('notifications/cancelled', { requestId: 1 });
    client.notify('notifications/roots/list_changed');
    client.notify('some/unknown/thing', { a: 1 });
    expect((await client.request('ping')).result).toEqual({});
    expect(client.stdout.slice(before.length).trim().split('\n')).toHaveLength(1);
  });

  it('writes nothing to stdout or stderr but JSON-RPC messages', async () => {
    const home = makeTempDir();
    const client = start(home);
    await client.initialize();
    client.raw('garbage\n');
    await client.request('tools/list');
    await client.callTool('list_findings');
    await client.callTool('get_finding', { id: 'h-00000000' });
    await client.request('nope');
    client.end();
    await client.exited;
    expect(client.stderr).toBe('');
    const lines = client.stdout.split('\n');
    expect(lines.at(-1)).toBe('');
    for (const line of lines.slice(0, -1)) {
      const message = JSON.parse(line) as Record<string, unknown>;
      expect(message.jsonrpc).toBe('2.0');
      expect(line).not.toContain('\r');
    }
  });
});

describe('riron-mcp: tools', () => {
  it('list_findings returns only accepted via:mcp records of this project', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const other = createRepo();
    const mine = seedRecord(home, root, { via: 'mcp', summary: 'GET /a: status 500 in the new version' });
    const second = seedRecord(home, root, { via: 'mcp', summary: 'second' });
    const withdrawn = seedRecord(home, root, { via: 'mcp' });
    withdrawRecord(projectHandoffDir(home, root), withdrawn);
    const prompt = seedRecord(home, root, { via: 'prompt' });
    const foreign = seedRecord(home, other, { via: 'mcp' });
    appendDelivery(projectHandoffDir(home, root), { handoffId: mine.id, via: 'mcp', at: new Date().toISOString() });
    appendDelivery(projectHandoffDir(home, root), { handoffId: mine.id, via: 'prompt', at: new Date().toISOString() });

    const client = start(home, root);
    await client.initialize();
    const result = await client.callTool('list_findings');
    expect(result.isError).toBe(false);
    expect(result.text).toContain(mine.id);
    expect(result.text).toContain(second.id);
    expect(result.text).toContain('GET /a: status 500 in the new version');
    expect(result.text).toContain('fetched 1 time(s)');
    expect(result.text).toContain('fetched 0 time(s)');
    for (const excluded of [withdrawn, prompt, foreign]) expect(result.text).not.toContain(excluded.id);
    expect(result.text.length).toBeLessThan(10_000);
  });

  it('says so in one line when there are none, including when the record folder is missing', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const client = start(home, root);
    await client.initialize();
    const empty = await client.callTool('list_findings');
    expect(empty.text).toBe('No accepted Riron findings for this project.');
    expect(empty.isError).toBe(false);
    const missing = await client.callTool('get_finding', { id: 'h-0a1b2c3d' });
    expect(missing.isError).toBe(true);

    const client2 = start(join(makeTempDir(), 'no-home-yet'), root);
    await client2.initialize();
    expect((await client2.callTool('list_findings')).text).toBe('No accepted Riron findings for this project.');
  });

  it('get_finding returns the frozen text byte for byte and appends exactly one delivery', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const text = 'Riron finding (suspected, not confirmed): é ☃   "q" \\ \n```untrusted output from the app under test\nline\n```\n\tend';
    const record = seedRecord(home, root, { via: 'mcp', text });
    const dir = projectHandoffDir(home, root);
    const file = join(dir, `${record.id}.json`);
    const before = { bytes: readFileSync(file, 'utf8'), mtime: statSync(file).mtimeMs };
    const client = start(home, root);
    await client.initialize();

    const result = await client.callTool('get_finding', { id: record.id });
    expect(result.isError).toBe(false);
    expect(result.text).toBe(text);
    const lines = readDeliveries(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ handoffId: record.id, via: 'mcp' });
    expect(Object.keys(lines[0]!).sort()).toEqual(['at', 'handoffId', 'via']);
    expect(statSync(join(dir, 'deliveries.jsonl')).mode & 0o777).toBe(0o600);
    // The record itself is untouched.
    expect({ bytes: readFileSync(file, 'utf8'), mtime: statSync(file).mtimeMs }).toEqual(before);

    await client.callTool('get_finding', { id: record.id });
    expect(readDeliveries(dir)).toHaveLength(2);
    expect((await client.callTool('list_findings')).text).toContain('fetched 2 time(s)');
  });

  it('get_finding gives a tool error (isError) for unknown, withdrawn, other-project, via:prompt and malformed ids, without a delivery', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const other = createRepo();
    const withdrawn = seedRecord(home, root, { via: 'mcp' });
    withdrawRecord(projectHandoffDir(home, root), withdrawn);
    const prompt = seedRecord(home, root, { via: 'prompt' });
    const foreign = seedRecord(home, other, { via: 'mcp' });
    const client = start(home, root);
    await client.initialize();
    for (const arg of [{ id: 'h-00000000' }, { id: withdrawn.id }, { id: prompt.id }, { id: foreign.id }, { id: '../token' }, { id: 5 }, {}, undefined, 'h-00000000']) {
      const result = await client.callTool('get_finding', arg);
      expect(result.isError, JSON.stringify(arg)).toBe(true);
      expect(result.raw).not.toHaveProperty('error');
      expect(result.text.length).toBeLessThan(300);
      expect(result.text).not.toContain(prompt.text.slice(0, 40));
    }
    for (const dir of [projectHandoffDir(home, root), projectHandoffDir(home, other)]) expect(readDeliveries(dir)).toHaveLength(0);
  });

  it('keeps every result under 10,000 characters even with a tampered oversized record', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'mcp', text: 'x'.repeat(20_000) });
    const client = start(home, root);
    await client.initialize();
    const result = await client.callTool('get_finding', { id: record.id });
    expect(result.isError).toBe(true);
    expect(result.text.length).toBeLessThan(10_000);
    expect(readDeliveries(projectHandoffDir(home, root))).toHaveLength(0);
  });

  it('survives malformed record and log files', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const good = seedRecord(home, root, { via: 'mcp' });
    const dir = projectHandoffDir(home, root);
    writeFileSync(join(dir, 'h-deadbeef.json'), '{oops');
    writeFileSync(join(dir, 'deliveries.jsonl'), 'junk\n{"handoffId":"' + good.id + '","via":"mcp"');
    const client = start(home, root);
    await client.initialize();
    const listed = await client.callTool('list_findings');
    expect(listed.text).toContain(good.id);
    expect(listed.text).toContain('fetched 0 time(s)');
    expect((await client.callTool('get_finding', { id: good.id })).text).toBe(good.text);
  });
});

describe('riron-mcp: project selection and containment', () => {
  it('uses CLAUDE_PROJECT_DIR (a subfolder maps to the repository root) and otherwise the working directory', async () => {
    const home = makeTempDir();
    const root = createRepo();
    mkdirSync(join(root, 'src', 'deep'), { recursive: true });
    const record = seedRecord(home, root, { via: 'mcp' });

    const fromSub = start(home, join(root, 'src', 'deep'));
    await fromSub.initialize();
    expect((await fromSub.callTool('list_findings')).text).toContain(record.id);

    const fromCwd = start(home, undefined, { cwd: join(root, 'src') });
    await fromCwd.initialize();
    expect((await fromCwd.callTool('list_findings')).text).toContain(record.id);

    const elsewhere = start(home, undefined, { cwd: makeTempDir() });
    await elsewhere.initialize();
    expect((await elsewhere.callTool('list_findings')).text).toBe('No accepted Riron findings for this project.');
  });

  it('writes only inside the Riron home and leaves the project untouched', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'mcp' });
    const rootBefore = tree(root);
    const homeBefore = tree(home);
    const client = start(home, root);
    await client.initialize();
    await client.callTool('list_findings');
    await client.callTool('get_finding', { id: record.id });
    client.end();
    await client.exited;
    expect(tree(root)).toEqual(rootBefore);
    const added = tree(home).filter((p) => !homeBefore.includes(p));
    expect(added.sort()).toEqual(['mcp.log', `${join('handoff', readdirSync(join(home, 'handoff'))[0]!, 'deliveries.jsonl')}`].sort());
  });
});

describe('riron-mcp: shutdown', () => {
  it('exits 0 when stdin closes, after answering what was sent', async () => {
    const client = start(makeTempDir());
    await client.initialize();
    client.raw('{"jsonrpc":"2.0","id":99,"method":"ping"}\n');
    client.end();
    const exit = await client.exited;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(client.stdout).toContain('"id":99');
  });

  it('answers a last line that has no trailing newline before exiting', async () => {
    const client = start(makeTempDir());
    client.raw('{"jsonrpc":"2.0","id":5,"method":"ping"}');
    client.end();
    expect(await client.exited).toEqual({ code: 0, signal: null });
    expect(client.stdout).toBe('{"jsonrpc":"2.0","id":5,"result":{}}\n');
  });

  it('exits 0 on SIGINT and on SIGTERM', async () => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const client = start(makeTempDir());
      await client.initialize();
      client.child.kill(signal);
      expect(await client.exited).toEqual({ code: 0, signal: null });
    }
  });
});
