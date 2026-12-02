import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDOFF_DIR } from '../../src/home/index.js';
import { createRecord, newHandoffId, buildHandoffText, summaryOf, appendDelivery } from '../../src/handoff/index.js';
import type { HandoffRecord, HandoffVia } from '../../src/handoff/index.js';
import { INSPECTIONS_DIR } from '../../src/probe/report.js';
import type { Finding, Report } from '../../src/probe/report.js';
import { projectFolderName } from '../../src/watch/index.js';

export const MCP_SCRIPT = fileURLToPath(new URL('../../src/mcp/riron-mcp.ts', import.meta.url));

export function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    kind: 'new-failure',
    evidenceLevel: 'differential probe',
    label: 'suspected',
    summary: 'GET /todos/:id: status 500 in the new version; status 200 in the reference',
    probeId: 'http:GET:/todos/:id:abcd1234',
    probe: {
      id: 'http:GET:/todos/:id:abcd1234',
      kind: 'http',
      source: 'generated:route',
      request: { method: 'GET', path: '/todos/:id' },
      params: ['id'],
    },
    evidence: {
      reference: 'status 200',
      next: 'status 500',
      firstErrorLine: 'TypeError: Cannot read properties of undefined (reading "title")',
      log: ['GET /todos/7', 'TypeError: Cannot read properties of undefined (reading "title")', '    at handler (server.js:12:5)'],
    },
    ...overrides,
  };
}

export function makeReport(findings: Finding[] = [makeFinding()]): Report {
  return {
    status: 'compared',
    reference: { rev: 'abc1234', treeId: 'a'.repeat(40), exportDir: '/x/ref' },
    next: { treeId: 'b'.repeat(40), exportDir: '/x/new' },
    findings,
    results: [],
    bindings: [{ probeId: 'http:GET:/todos/:id:abcd1234', param: 'id', value: '7', from: 'http:GET:/todos:11111111' }],
    coverage: { probes: 1, byVerdict: {}, referenceNotFound: 0 },
    timing: { runs: [], totalMs: 1 },
    noiseSummary: { probesWithNoise: 0, noise: [] },
    discovery: { routes: 1, pages: 0, bins: 0 },
    runs: [],
    warnings: [],
  };
}

/** Writes `<home>/inspections/<project>/<name>/report.json` and returns the inspection name. */
export function writeInspectionFile(home: string, projectRoot: string, report: Report, name = '20261201T231959Z-73631cca'): string {
  const dir = join(home, INSPECTIONS_DIR, projectFolderName(projectRoot), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return name;
}

export function projectHandoffDir(home: string, projectRoot: string): string {
  return join(home, HANDOFF_DIR, projectFolderName(projectRoot));
}

let counter = 0;

/** Writes an accepted record straight into the store (what `accept` does after the user says y). */
export function seedRecord(
  home: string,
  projectRoot: string,
  options: { via: HandoffVia; state?: 'accepted' | 'withdrawn'; text?: string; createdAt?: string; finding?: number; summary?: string } = { via: 'mcp' },
): HandoffRecord {
  const id = newHandoffId();
  const finding = makeFinding();
  const text = options.text ?? buildHandoffText(id, finding, makeReport());
  counter += 1;
  const record: HandoffRecord = {
    id,
    projectRoot,
    inspection: '20261201T231959Z-73631cca',
    finding: options.finding ?? counter,
    via: options.via,
    state: options.state ?? 'accepted',
    createdAt: options.createdAt ?? new Date(Date.UTC(2026, 11, 1, 12, 0, counter)).toISOString(),
    summary: options.summary ?? summaryOf(finding),
    text,
    textSha256: 'x'.repeat(64),
  };
  createRecord(projectHandoffDir(home, projectRoot), record);
  return record;
}

export { appendDelivery };

export interface PostResult {
  status: number;
  body: string;
  elapsedMs: number;
}

/** POSTs one hook event to the engine and returns the status and body. */
export function postEvent(port: number, token: string, event: Record<string, unknown>): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const body = JSON.stringify(event);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/hooks/claude',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), 'X-Riron-Token': token },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), elapsedMs: performance.now() - started }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

export const promptEvent = (cwd: string, sessionId = 's1') => ({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, cwd, prompt: 'hi' });

/** A spawned riron-mcp.ts with a tiny JSON-RPC client. */
export class McpClient {
  readonly child: ChildProcessWithoutNullStreams;
  stdout = '';
  stderr = '';
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<number, (message: Record<string, unknown>) => void>();
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(options: { home: string; projectDir?: string; cwd?: string; env?: Record<string, string> }) {
    const env: NodeJS.ProcessEnv = { ...process.env, RIRON_HOME: options.home, ...options.env };
    delete env.CLAUDE_PROJECT_DIR;
    if (options.projectDir !== undefined) env.CLAUDE_PROJECT_DIR = options.projectDir;
    this.child = spawn(process.execPath, ['--no-warnings', MCP_SCRIPT], { env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.stdout += chunk;
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline === -1) break;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        const message = JSON.parse(line) as Record<string, unknown>;
        const resolve = typeof message.id === 'number' ? this.waiting.get(message.id) : undefined;
        if (resolve !== undefined) {
          this.waiting.delete(message.id as number);
          resolve(message);
        }
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => (this.stderr += chunk.toString()));
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((resolve) => this.child.on('close', (code, signal) => resolve({ code, signal })));
  }

  /** Sends a request and resolves with the whole JSON-RPC response. */
  request(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const answer = new Promise<Record<string, unknown>>((resolve) => this.waiting.set(id, resolve));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return answer;
  }

  notify(method: string, params?: unknown): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`);
  }

  raw(text: string): void {
    this.child.stdin.write(text);
  }

  async initialize(version = '2025-11-25'): Promise<Record<string, unknown>> {
    const response = await this.request('initialize', {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'test-client', version: '9.9.9' },
    });
    this.notify('notifications/initialized');
    return response;
  }

  async callTool(name: string, args?: unknown): Promise<{ text: string; isError: boolean; raw: Record<string, unknown> }> {
    const response = await this.request('tools/call', { name, ...(args === undefined ? {} : { arguments: args }) });
    const result = response.result as { content?: Array<{ text: string }>; isError?: boolean } | undefined;
    return { text: result?.content?.[0]?.text ?? '', isError: result?.isError === true, raw: response };
  }

  end(): void {
    this.child.stdin.end();
  }

  kill(): void {
    this.child.kill('SIGKILL');
  }
}
