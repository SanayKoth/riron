import { randomBytes } from 'node:crypto';
import { closeSync, constants, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Accepted findings ("hand-offs"). A record is written once by `accept` and rewritten only by
 * `withdraw`. Deliveries are never stored in a record: both delivery paths only append a line to
 * `deliveries.jsonl`, and "delivered" is computed from that log.
 *
 * The MCP server (src/mcp/riron-mcp.ts) is self-contained and reads these files with its own copy
 * of the format; test/mcp keeps the two in step.
 */
export const DELIVERIES_FILE = 'deliveries.jsonl';
export const HANDOFF_ID = /^h-[0-9a-f]{8}$/;
/** Each log line must stay far below PIPE_BUF so a single append never interleaves with another. */
export const MAX_DELIVERY_LINE_BYTES = 1024;
const MAX_FIELD_CHARS = 200;

export type HandoffVia = 'mcp' | 'prompt';
export type HandoffState = 'accepted' | 'withdrawn';

export interface HandoffRecord {
  id: string;
  projectRoot: string;
  /** The inspection folder name, e.g. 20261201T231959Z-73631cca. */
  inspection: string;
  /** 1-based number of the finding in that inspection's report. */
  finding: number;
  via: HandoffVia;
  state: HandoffState;
  createdAt: string;
  withdrawnAt?: string;
  /** One line, for lists. Also part of the frozen text. */
  summary: string;
  /** The frozen hand-off text: every delivery sends exactly this. */
  text: string;
  textSha256: string;
}

export interface DeliveryLine {
  handoffId: string;
  via: HandoffVia;
  at: string;
  sessionId?: string;
  promptId?: string;
}

export type SkipReporter = (message: string) => void;

export function newHandoffId(): string {
  return `h-${randomBytes(4).toString('hex')}`;
}

function isVia(value: unknown): value is HandoffVia {
  return value === 'mcp' || value === 'prompt';
}

/** Returns the value as a record, or null when a field is missing or has the wrong type. */
export function parseRecord(value: unknown): HandoffRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.id !== 'string' || !HANDOFF_ID.test(r.id)) return null;
  if (typeof r.projectRoot !== 'string' || typeof r.inspection !== 'string') return null;
  if (typeof r.finding !== 'number' || !Number.isInteger(r.finding) || r.finding < 1) return null;
  if (!isVia(r.via)) return null;
  if (r.state !== 'accepted' && r.state !== 'withdrawn') return null;
  if (typeof r.createdAt !== 'string' || typeof r.summary !== 'string') return null;
  if (typeof r.text !== 'string' || typeof r.textSha256 !== 'string') return null;
  return {
    id: r.id,
    projectRoot: r.projectRoot,
    inspection: r.inspection,
    finding: r.finding,
    via: r.via,
    state: r.state,
    createdAt: r.createdAt,
    ...(typeof r.withdrawnAt === 'string' ? { withdrawnAt: r.withdrawnAt } : {}),
    summary: r.summary,
    text: r.text,
    textSha256: r.textSha256,
  };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function tempName(dir: string, id: string): string {
  return join(dir, `.${id}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
}

const recordPath = (projectDir: string, id: string): string => join(projectDir, `${id}.json`);

/**
 * Writes a new record atomically (temp file, then a hard link that fails if the id exists), mode
 * 0600. Throws when the id is already taken.
 */
export function createRecord(projectDir: string, record: HandoffRecord): void {
  ensureDir(projectDir);
  const temp = tempName(projectDir, record.id);
  try {
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    linkSync(temp, recordPath(projectDir, record.id));
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Replaces a record atomically (temp file in the same folder, then rename), mode 0600. */
export function replaceRecord(projectDir: string, record: HandoffRecord): void {
  const temp = tempName(projectDir, record.id);
  try {
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, recordPath(projectDir, record.id));
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function readRecord(projectDir: string, id: string, onSkip?: SkipReporter): HandoffRecord | null {
  if (!HANDOFF_ID.test(id)) return null;
  try {
    const record = parseRecord(JSON.parse(readFileSync(recordPath(projectDir, id), 'utf8')));
    if (record === null) onSkip?.(`ignored malformed record ${id}.json`);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onSkip?.(`could not read record ${id}.json: ${(error as Error).message}`);
    return null;
  }
}

/** All records of one project folder, oldest first. Unreadable or malformed files are skipped. */
export function listRecords(projectDir: string, onSkip?: SkipReporter): HandoffRecord[] {
  let names: string[];
  try {
    names = readdirSync(projectDir);
  } catch {
    return [];
  }
  const records: HandoffRecord[] = [];
  for (const name of names) {
    const match = /^(h-[0-9a-f]{8})\.json$/.exec(name);
    if (match?.[1] === undefined) continue;
    const record = readRecord(projectDir, match[1], onSkip);
    if (record !== null) records.push(record);
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** The project folders under `<home>/handoff`: [folder name, absolute path]. */
export function listProjectDirs(handoffRoot: string): Array<[string, string]> {
  let names: string[];
  try {
    names = readdirSync(handoffRoot);
  } catch {
    return [];
  }
  const out: Array<[string, string]> = [];
  for (const name of names) {
    const dir = join(handoffRoot, name);
    try {
      if (statSync(dir).isDirectory()) out.push([name, dir]);
    } catch {
      /* gone */
    }
  }
  return out;
}

export function findRecordById(handoffRoot: string, id: string, onSkip?: SkipReporter): { record: HandoffRecord; projectDir: string } | null {
  for (const [, dir] of listProjectDirs(handoffRoot)) {
    const record = readRecord(dir, id, onSkip);
    if (record !== null) return { record, projectDir: dir };
  }
  return null;
}

/** An accepted (not withdrawn) record for the same finding, if any. */
export function findActiveForFinding(records: readonly HandoffRecord[], inspection: string, finding: number): HandoffRecord | undefined {
  return records.find((r) => r.state === 'accepted' && r.inspection === inspection && r.finding === finding);
}

export function withdrawRecord(projectDir: string, record: HandoffRecord, now: Date = new Date()): HandoffRecord {
  const withdrawn: HandoffRecord = { ...record, state: 'withdrawn', withdrawnAt: now.toISOString() };
  replaceRecord(projectDir, withdrawn);
  return withdrawn;
}

function clip(value: string): string {
  return value.length > MAX_FIELD_CHARS ? value.slice(0, MAX_FIELD_CHARS) : value;
}

/**
 * Appends one delivery line with a single write on an O_APPEND descriptor (mode 0600). No process
 * ever rewrites this file.
 */
export function appendDelivery(projectDir: string, line: DeliveryLine): void {
  const safe: DeliveryLine = {
    handoffId: line.handoffId,
    via: line.via,
    at: line.at,
    ...(line.sessionId === undefined ? {} : { sessionId: clip(line.sessionId) }),
    ...(line.promptId === undefined ? {} : { promptId: clip(line.promptId) }),
  };
  const data = `${JSON.stringify(safe)}\n`;
  if (Buffer.byteLength(data) > MAX_DELIVERY_LINE_BYTES) throw new Error('delivery line too long');
  ensureDir(projectDir);
  const fd = openSync(join(projectDir, DELIVERIES_FILE), constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

function parseDelivery(value: unknown): DeliveryLine | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const d = value as Record<string, unknown>;
  if (typeof d.handoffId !== 'string' || !isVia(d.via) || typeof d.at !== 'string') return null;
  return {
    handoffId: d.handoffId,
    via: d.via,
    at: d.at,
    ...(typeof d.sessionId === 'string' ? { sessionId: d.sessionId } : {}),
    ...(typeof d.promptId === 'string' ? { promptId: d.promptId } : {}),
  };
}

/** Reads the log. A malformed or partial line is skipped (and reported), never fatal. */
export function readDeliveries(projectDir: string, onSkip?: SkipReporter): DeliveryLine[] {
  let raw: string;
  try {
    raw = readFileSync(join(projectDir, DELIVERIES_FILE), 'utf8');
  } catch {
    return [];
  }
  const out: DeliveryLine[] = [];
  const lines = raw.split('\n');
  lines.forEach((text, index) => {
    if (text.trim() === '') return;
    let parsed: DeliveryLine | null = null;
    try {
      parsed = parseDelivery(JSON.parse(text));
    } catch {
      /* skipped below */
    }
    if (parsed === null) onSkip?.(`skipped ${index === lines.length - 1 ? 'partial' : 'malformed'} line ${index + 1} of ${DELIVERIES_FILE}`);
    else out.push(parsed);
  });
  return out;
}

export function deliveriesOf(lines: readonly DeliveryLine[], handoffId: string, via?: HandoffVia): DeliveryLine[] {
  return lines.filter((line) => line.handoffId === handoffId && (via === undefined || line.via === via));
}

/** A record is delivered for a path when the log has a line with its id and that path. */
export function isDelivered(lines: readonly DeliveryLine[], record: Pick<HandoffRecord, 'id' | 'via'>): boolean {
  return deliveriesOf(lines, record.id, record.via).length > 0;
}
