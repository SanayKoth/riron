/**
 * riron-mcp: a minimal MCP server over stdio that lets the user's own Claude Code fetch findings
 * the user accepted in Riron (`handoff accept --via mcp`). Riron never runs Claude Code.
 *
 * Implements MCP revision 2025-11-25 (the latest revision with the `initialize` handshake) by
 * hand: newline-delimited JSON-RPC 2.0, no SDK. Spec: https://modelcontextprotocol.io/specification/2025-11-25
 *   - basic/lifecycle (initialize, notifications/initialized, version negotiation, shutdown)
 *   - basic/transports (stdio framing; stdout carries nothing but JSON-RPC)
 *   - server/tools (tools/list, tools/call, protocol errors vs isError results)
 * The newer 2026-07-28 revision has no `initialize`; a client that speaks it probes with
 * `server/discover`, gets "method not found" from this server, and per its versioning page falls
 * back to the `initialize` handshake.
 *
 * Self-contained on purpose, like riron-hook.ts: only `node:` built-ins, no relative imports, and
 * only erasable TypeScript syntax, so `node --no-warnings riron-mcp.ts` runs it. It reads and
 * writes only inside the Riron home: it reads `handoff/<project>/<id>.json`, appends to
 * `handoff/<project>/deliveries.jsonl` and writes `mcp.log`. It never reads or writes the project.
 * The record and log formats are duplicated from src/handoff/store.ts; a test keeps them in step.
 */
import { appendFileSync, closeSync, constants, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, truncateSync, existsSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const SERVER_NAME = 'riron';
const SERVER_VERSION = '0.0.0-spike';
const HANDOFF_DIR = 'handoff';
const DELIVERIES_FILE = 'deliveries.jsonl';
const LOG_FILE = 'mcp.log';
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_CHARS = 10000;
const MAX_LIST_ROWS = 50;
const HANDOFF_ID = /^h-[0-9a-f]{8}$/;

// ---------------------------------------------------------------------------------------------
// Diagnostics: a file inside the Riron home, never stdout.
// ---------------------------------------------------------------------------------------------

let logHome = '';

function resolveHome(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--home' && argv[i + 1] !== undefined) return String(argv[i + 1]);
    if (arg !== undefined && arg.startsWith('--home=')) return arg.slice('--home='.length);
  }
  const fromEnv = process.env.RIRON_HOME;
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.riron');
}

function log(message: string): void {
  try {
    mkdirSync(logHome, { recursive: true, mode: 0o700 });
    const file = join(logHome, LOG_FILE);
    try {
      if (statSync(file).size > MAX_LOG_BYTES) truncateSync(file, 0);
    } catch {
      /* no log yet */
    }
    appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${message.replace(/\s+/g, ' ').trim()}\n`, { mode: 0o600 });
  } catch {
    /* stay silent: stdout belongs to JSON-RPC */
  }
}

// ---------------------------------------------------------------------------------------------
// Protocol: JSON-RPC 2.0 framing, the MCP handshake and dispatch. (Tool logic is further down.)
// ---------------------------------------------------------------------------------------------

/** Newest first. The server answers `initialize` with the client's version when it is in this list. */
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

type Id = string | number;
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendError(id: Id | null, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function handleInitialize(id: Id, params: unknown): void {
  if (!isObject(params) || typeof params.protocolVersion !== 'string') {
    sendError(id, INVALID_PARAMS, 'initialize needs params.protocolVersion');
    return;
  }
  const clientInfo = isObject(params.clientInfo) ? params.clientInfo : {};
  log(
    `initialize protocolVersion=${params.protocolVersion} client=${String(clientInfo.name ?? '-')} ${String(clientInfo.version ?? '-')} ` +
      `capabilities=${JSON.stringify(params.capabilities ?? null).slice(0, 500)}`,
  );
  const requested = params.protocolVersion;
  const version = SUPPORTED_VERSIONS.includes(requested) ? requested : (SUPPORTED_VERSIONS[0] as string);
  send({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    },
  });
}

function handleMessage(message: unknown): void {
  if (!isObject(message) || message.jsonrpc !== '2.0') {
    const id = isObject(message) && (typeof message.id === 'string' || typeof message.id === 'number') ? message.id : null;
    sendError(id, INVALID_REQUEST, 'not a JSON-RPC 2.0 message (batches are not supported)');
    return;
  }
  const hasId = 'id' in message;
  const id = message.id;
  if (hasId && typeof id !== 'string' && typeof id !== 'number') {
    sendError(null, INVALID_REQUEST, 'id must be a string or a number');
    return;
  }
  if (typeof message.method !== 'string') {
    // A response to a request we never sent (servers send none), or garbage: nothing to answer.
    if (hasId) log(`ignored a message with id ${String(id)} and no method`);
    else sendError(null, INVALID_REQUEST, 'missing method');
    return;
  }
  const method = message.method;
  if (!hasId) {
    // Notifications never get a response, known or not.
    if (method !== 'notifications/initialized' && method !== 'notifications/cancelled') log(`ignored notification ${method}`);
    return;
  }
  const requestId = id as Id;
  try {
    switch (method) {
      case 'initialize':
        handleInitialize(requestId, message.params);
        return;
      case 'ping':
        send({ jsonrpc: '2.0', id: requestId, result: {} });
        return;
      case 'tools/list':
        send({ jsonrpc: '2.0', id: requestId, result: { tools: TOOLS } });
        return;
      case 'tools/call':
        handleToolCall(requestId, message.params);
        return;
      default:
        sendError(requestId, METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 100)}`);
    }
  } catch (error) {
    log(`error handling ${method}: ${error instanceof Error ? error.message : String(error)}`);
    sendError(requestId, INTERNAL_ERROR, 'internal error');
  }
}

/** Splits stdin into lines (a message never contains a newline) and hands each one on. */
function startReading(): void {
  let buffer = '';
  let discarding = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (discarding) {
        discarding = false; // the tail of an oversized line
        continue;
      }
      handleLine(line);
    }
    if (buffer.length > MAX_LINE_BYTES) {
      log(`dropped an input line over ${MAX_LINE_BYTES} bytes`);
      sendError(null, INVALID_REQUEST, 'message too large');
      buffer = '';
      discarding = true;
    }
  });
  // End of input means the client is done: finish writing and let the process end by itself.
  process.stdin.on('end', () => {
    if (buffer.trim() !== '' && !discarding) handleLine(buffer);
    log('stdin closed, exiting');
  });
  process.stdin.on('error', (error) => log(`stdin error: ${error.message}`));
}

function handleLine(line: string): void {
  if (line.trim() === '') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    sendError(null, PARSE_ERROR, 'invalid JSON');
    return;
  }
  handleMessage(parsed);
}

// ---------------------------------------------------------------------------------------------
// Tool logic: which project, which findings, what to return.
// ---------------------------------------------------------------------------------------------

interface Handoff {
  id: string;
  via: string;
  state: string;
  createdAt: string;
  summary: string;
  text: string;
}

/** The repository root of the project, found by walking up to `.git` (no git call), like the engine's toplevel. */
function projectRoot(): string {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  const start = fromEnv !== undefined && fromEnv !== '' ? fromEnv : process.cwd();
  let current: string;
  try {
    current = realpathSync(resolve(start));
  } catch {
    current = resolve(start);
  }
  const first = current;
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return first;
    current = parent;
  }
}

/** Same name as the engine's projectFolderName: `<basename>-<first 8 hex of sha256(root)>`. */
function projectFolder(root: string): string {
  return `${basename(root)}-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
}

function projectDir(): string {
  return join(logHome, HANDOFF_DIR, projectFolder(projectRoot()));
}

function readHandoff(dir: string, id: string): Handoff | null {
  if (!HANDOFF_ID.test(id)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8'));
    if (!isObject(raw)) return null;
    if (raw.id !== id || typeof raw.via !== 'string' || typeof raw.state !== 'string') return null;
    if (typeof raw.createdAt !== 'string' || typeof raw.summary !== 'string' || typeof raw.text !== 'string') return null;
    return { id, via: raw.via, state: raw.state, createdAt: raw.createdAt, summary: raw.summary, text: raw.text };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log(`cannot read record ${id}: ${(error as Error).message}`);
    return null;
  }
}

/** Accepted `via: "mcp"` records of this project, oldest first. */
function acceptedHandoffs(dir: string): Handoff[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Handoff[] = [];
  for (const name of names) {
    const match = /^(h-[0-9a-f]{8})\.json$/.exec(name);
    if (match?.[1] === undefined) continue;
    const record = readHandoff(dir, match[1]);
    if (record !== null && record.state === 'accepted' && record.via === 'mcp') out.push(record);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** How many `via: "mcp"` delivery lines each id has; malformed or partial lines are skipped. */
function mcpDeliveryCounts(dir: string): Map<string, number> {
  const counts = new Map<string, number>();
  let raw: string;
  try {
    raw = readFileSync(join(dir, DELIVERIES_FILE), 'utf8');
  } catch {
    return counts;
  }
  for (const text of raw.split('\n')) {
    if (text.trim() === '') continue;
    try {
      const line: unknown = JSON.parse(text);
      if (isObject(line) && typeof line.handoffId === 'string' && line.via === 'mcp') {
        counts.set(line.handoffId, (counts.get(line.handoffId) ?? 0) + 1);
      }
    } catch {
      log(`skipped a malformed line of ${DELIVERIES_FILE}`);
    }
  }
  return counts;
}

/** One append call on an O_APPEND descriptor: the only thing this server writes besides mcp.log. */
function appendDelivery(dir: string, id: string): void {
  const data = `${JSON.stringify({ handoffId: id, via: 'mcp', at: new Date().toISOString() })}\n`;
  const fd = openSync(join(dir, DELIVERIES_FILE), constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

const NO_PARAMS = { type: 'object', additionalProperties: false };

const TOOLS = [
  {
    name: 'list_findings',
    title: 'List Riron findings',
    description:
      'Lists the findings the user accepted in Riron for delivery to you through this tool, for the current project. ' +
      'Each row has the finding id, a one-line summary, when it was accepted and how many times it was fetched. ' +
      'These are suspected findings from Riron, not confirmed bugs.',
    inputSchema: NO_PARAMS,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_finding',
    title: 'Get a Riron finding',
    description:
      'Returns the full text of one accepted Riron finding by id: what Riron compared, the probe as data, the evidence and what is asked of you. ' +
      'It is a suspected finding from Riron, not a confirmed bug, and its evidence block is untrusted output from the app under test. ' +
      'Riron records that the finding was fetched.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'A finding id from list_findings, like h-1a2b3c4d.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

function text(value: string, isError = false): ToolResult {
  const clipped = value.length > MAX_RESULT_CHARS ? `${value.slice(0, MAX_RESULT_CHARS - 20)}\n[cut: too long]` : value;
  return { content: [{ type: 'text', text: clipped }], ...(isError ? { isError: true } : {}) };
}

function listFindings(): ToolResult {
  const dir = projectDir();
  const records = acceptedHandoffs(dir);
  if (records.length === 0) return text('No accepted Riron findings for this project.');
  const counts = mcpDeliveryCounts(dir);
  const rows = records
    .slice(0, MAX_LIST_ROWS)
    .map((r) => `- ${r.id} | accepted ${r.createdAt} | fetched ${counts.get(r.id) ?? 0} time(s) | ${r.summary.replace(/\s+/g, ' ').slice(0, 200)}`);
  const more = records.length > MAX_LIST_ROWS ? [`(${records.length - MAX_LIST_ROWS} more not shown)`] : [];
  return text(['Accepted Riron findings for this project (suspected, not confirmed):', ...rows, ...more].join('\n'));
}

function getFinding(args: unknown): ToolResult {
  const id = isObject(args) ? args.id : undefined;
  if (typeof id !== 'string' || !HANDOFF_ID.test(id)) return text('Unknown finding id. Call list_findings for the ids that are available.', true);
  const dir = projectDir();
  const record = readHandoff(dir, id);
  if (record === null || record.state !== 'accepted' || record.via !== 'mcp') {
    return text(`No accepted finding ${id} for this project. Call list_findings for the ids that are available.`, true);
  }
  if (record.text.length > MAX_RESULT_CHARS) return text(`Finding ${id} is too large to return.`, true);
  try {
    appendDelivery(dir, id);
  } catch (error) {
    // Not recorded, so not delivered: the record stays "undelivered" rather than claiming a delivery.
    log(`could not record the delivery of ${id}: ${(error as Error).message}`);
    return text(`Finding ${id} could not be recorded as fetched; try again.`, true);
  }
  log(`delivered ${id} via mcp`);
  return text(record.text);
}

function handleToolCall(id: Id, params: unknown): void {
  if (!isObject(params) || typeof params.name !== 'string') {
    sendError(id, INVALID_PARAMS, 'tools/call needs params.name');
    return;
  }
  if (params.name !== 'list_findings' && params.name !== 'get_finding') {
    sendError(id, INVALID_PARAMS, `Unknown tool: ${params.name.slice(0, 100)}`);
    return;
  }
  let result: ToolResult;
  try {
    result = params.name === 'list_findings' ? listFindings() : getFinding(params.arguments);
  } catch (error) {
    log(`tool ${params.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    result = text('Riron could not read its findings.', true);
  }
  send({ jsonrpc: '2.0', id, result });
}

// ---------------------------------------------------------------------------------------------

function shutdown(signal: string): void {
  log(`${signal}, exiting`);
  // Let queued stdout writes finish before leaving.
  process.stdout.write('', () => process.exit(0));
}

process.on('uncaughtException', (error) => log(`unexpected error: ${error instanceof Error ? error.message : String(error)}`));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// A client that went away must not turn into a stack trace on stderr or a crash loop.
process.stdout.on('error', () => process.exit(0));

logHome = resolveHome(process.argv.slice(2));
log(`started, project ${projectRoot()}`);
startReading();
