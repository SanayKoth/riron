import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { collectPromptContext, readDeliveries, runHandoffCommand } from '../../src/handoff/index.js';
import type { DeliveryLine } from '../../src/handoff/index.js';
import { ensureToken, startHookServer } from '../../src/index.js';
import type { HookServer } from '../../src/index.js';
import { createRepo, makeTempDir } from '../helpers/git.js';
import { McpClient, postEvent, projectHandoffDir, promptEvent, seedRecord } from '../helpers/handoff.js';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

beforeAll(async () => {
  const c = new McpClient({ home: makeTempDir() });
  await c.initialize();
  c.end();
  await c.exited;
});

async function engine(home: string): Promise<{ port: number; token: string }> {
  const token = ensureToken(home);
  const server: HookServer = await startHookServer({
    token,
    onEvent: () => {},
    promptContext: (e) => (e.cwd === undefined ? undefined : collectPromptContext({ home, cwd: e.cwd, sessionId: e.sessionId })),
  });
  closers.push(() => server.close());
  return { port: server.port, token };
}

describe('engine and MCP server on one project, at the same time', () => {
  it('20 get_finding calls and 20 prompt-submits interleaved: every log line parses, each prompt record is pushed once, every view agrees', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const dir = projectHandoffDir(home, root);
    const mcpRecords = [1, 2, 3].map(() => seedRecord(home, root, { via: 'mcp' }));
    // Big enough that only two fit in one prompt, so deliveries spread over several prompt-submits.
    const promptRecords = [1, 2, 3, 4].map((i) => seedRecord(home, root, { via: 'prompt', text: `${i}`.repeat(3500) }));
    const { port, token } = await engine(home);
    const clients = [new McpClient({ home, projectDir: root }), new McpClient({ home, projectDir: root })];
    closers.push(async () => clients.forEach((c) => c.kill()));
    await Promise.all(clients.map((c) => c.initialize()));

    const wanted = new Map<string, number>();
    const calls: Array<Promise<unknown>> = [];
    const pushed: string[] = [];
    for (let i = 0; i < 20; i++) {
      const record = mcpRecords[i % mcpRecords.length]!;
      wanted.set(record.id, (wanted.get(record.id) ?? 0) + 1);
      calls.push(
        clients[i % 2]!.callTool('get_finding', { id: record.id }).then((r) => {
          expect(r.isError).toBe(false);
          expect(r.text).toBe(record.text);
        }),
      );
      calls.push(
        postEvent(port, token, promptEvent(root, `session-${i}`)).then((r) => {
          expect([200, 204]).toContain(r.status);
          if (r.status === 200) pushed.push((JSON.parse(r.body) as { additionalContext: string }).additionalContext);
        }),
      );
    }
    await Promise.all(calls);

    // The raw log: every line is a complete JSON object.
    const raw = readFileSync(join(dir, 'deliveries.jsonl'), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const parsed: DeliveryLine[] = raw
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as DeliveryLine);
    expect(parsed).toHaveLength(20 + promptRecords.length);
    const skipped: string[] = [];
    expect(readDeliveries(dir, (m) => skipped.push(m))).toHaveLength(parsed.length);
    expect(skipped).toEqual([]);

    // Each prompt record was pushed exactly once, and the pushed text really contained it once.
    for (const record of promptRecords) {
      expect(parsed.filter((l) => l.handoffId === record.id && l.via === 'prompt')).toHaveLength(1);
      expect(pushed.join('\n').split(record.text).length - 1).toBe(1);
      expect(parsed.filter((l) => l.handoffId === record.id && l.via === 'mcp')).toHaveLength(0);
    }
    for (const record of mcpRecords) {
      expect(parsed.filter((l) => l.handoffId === record.id && l.via === 'mcp')).toHaveLength(wanted.get(record.id)!);
      expect(parsed.filter((l) => l.handoffId === record.id && l.via === 'prompt')).toHaveLength(0);
    }

    // list_findings (MCP) agrees with the log.
    const listed = (await clients[0]!.callTool('list_findings')).text;
    for (const record of mcpRecords) expect(listed).toMatch(new RegExp(`${record.id} \\|[^\\n]*fetched ${wanted.get(record.id)} time\\(s\\)`));

    // handoff list (CLI) agrees with the log.
    const out: string[] = [];
    await runHandoffCommand(['list', root], { home, cwd: root, out: (l) => out.push(l), err: () => {}, isTTY: false, ask: async () => '' });
    for (const record of [...mcpRecords, ...promptRecords]) {
      const row = out.find((l) => l.startsWith(`${record.id}  `))!;
      const count = record.via === 'mcp' ? wanted.get(record.id)! : 1;
      expect(row.split('deliveries: ')[1]!.split('; ')).toHaveLength(count);
      expect(row).toContain(`via ${record.via}`);
    }
  });
});

describe('prompt-submit latency', () => {
  it('answers in under 200 ms with 50 records', async () => {
    const home = makeTempDir();
    const root = createRepo();
    for (let i = 0; i < 25; i++) seedRecord(home, root, { via: 'prompt' });
    for (let i = 0; i < 25; i++) seedRecord(home, root, { via: 'mcp' });
    const { port, token } = await engine(home);
    await postEvent(port, token, promptEvent(root)); // warm the code path
    const times: number[] = [];
    let delivered = 1;
    for (let i = 0; i < 12; i++) {
      const result = await postEvent(port, token, promptEvent(root, `s${i}`));
      times.push(result.elapsedMs);
      if (result.status === 200) delivered++;
    }
    // 25 pending prompt records of about 1.4 KB each go out over a few prompts, then nothing is left.
    expect(delivered).toBeGreaterThan(2);
    expect(readDeliveries(projectHandoffDir(home, root)).length).toBe(25);
    expect(Math.max(...times)).toBeLessThan(200);
  });
});
